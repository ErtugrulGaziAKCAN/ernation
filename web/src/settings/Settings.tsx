import { Building2, CircleUserRound, DatabaseBackup, Import, Link2, LayoutGrid, SlidersHorizontal, Users } from 'lucide-react';
import { useId, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import type { User } from '../api';
import { useT } from '../i18n';
import { Avatar } from '../ui/Avatar';
import { Modal } from '../ui/Modal';
import { Account } from './Account';
import { BackupsPanel } from './Backups';
import { ImportPanel } from './Import';
import { Members } from './Members';
import { Preferences } from './Preferences';
import { settingsTabAllowed } from './settings-model';
import { closeSettings, openSettings, useSettingsTab, type SettingsTab } from './settings-ui';
import { TeamspacesList } from './TeamspacesList';
import { Tokens } from './Tokens';
import { WorkspaceGeneral } from './WorkspaceGeneral';
import './settings.css';
import { PHONE_QUERY } from '../ui/viewport';

// Notion's settings window: a list on the left (the account on top, then
// Hesap: Hesabım, Tercihler, Bağlantılar; Çalışma alanı: Genel (the owner
// only: workspace name and icon), Kişiler, Teamspace'ler, Notion'dan taşıma (the
// owner only, Plan 8 Task 1), Yedekler (the owner only, Plan 9 Task 3)), the section on the
// right. Guests get the account part only.
// The list is a vertical tablist (↑/↓, Home/End); the window is a Modal
// (focus trap, Escape, focus back to the opener). In a phone-sized window
// (settings.css, ≤ 767 px, the phone range) the list is a strip of tabs above the section, a
// horizontal tablist (←/→ as well).

const NARROW = PHONE_QUERY;
const narrowNow = () => typeof matchMedia === 'function' && matchMedia(NARROW).matches;
const onNarrow = (l: () => void) => {
  if (typeof matchMedia !== 'function') return () => {};
  const q = matchMedia(NARROW);
  q.addEventListener('change', l);
  return () => q.removeEventListener('change', l);
};

type Item = { tab: SettingsTab; icon: ReactNode };
const ACCOUNT: Item[] = [
  { tab: 'account', icon: <CircleUserRound size={18} /> },
  { tab: 'preferences', icon: <SlidersHorizontal size={18} /> },
  { tab: 'connections', icon: <Link2 size={18} /> },
];
const WORKSPACE_GENERAL: Item = { tab: 'workspace', icon: <Building2 size={18} /> };
const WORKSPACE: Item[] = [
  { tab: 'people', icon: <Users size={18} /> },
  { tab: 'teamspaces', icon: <LayoutGrid size={18} /> },
];
const WORKSPACE_IMPORT: Item = { tab: 'import', icon: <Import size={18} /> };
const WORKSPACE_BACKUPS: Item = { tab: 'backups', icon: <DatabaseBackup size={18} /> };

export function SettingsWindow({ user }: { user: User }) {
  const tab = useSettingsTab();
  if (!tab) return null;
  return <SettingsBody user={user} tab={settingsTabAllowed(tab, user.role) ? tab : 'account'} />;
}

function SettingsBody({ user, tab }: { user: User; tab: SettingsTab }) {
  const m = useT();
  const id = useId();
  const groups: { label: string; items: Item[] }[] = [{ label: m.settings.account, items: ACCOUNT }];
  if (user.role !== 'guest') groups.push({ label: m.settings.workspace, items: user.role === 'owner' ? [WORKSPACE_GENERAL, ...WORKSPACE, WORKSPACE_IMPORT, WORKSPACE_BACKUPS] : WORKSPACE });
  const order = groups.flatMap((g) => g.items.map((i) => i.tab));
  const narrow = useSyncExternalStore(onNarrow, narrowNow, () => false);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = order.indexOf(tab);
    const to =
      e.key === 'ArrowDown' || e.key === 'ArrowRight' ? order[(i + 1) % order.length] :
      e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? order[(i - 1 + order.length) % order.length] :
      e.key === 'Home' ? order[0] :
      e.key === 'End' ? order[order.length - 1] : undefined;
    if (!to) return;
    e.preventDefault();
    openSettings(to);
    document.getElementById(`${id}-${to}`)?.focus();
  };

  return (
    <Modal label={m.settings.title} onClose={closeSettings} bare className="settings-modal" searchOver>
      <div className="settings">
        <div className="settings-nav">
          <div className="settings-nav-me">
            <Avatar id={user.id} name={user.name} emoji={user.avatar} small />
            <span className="settings-nav-me-text">
              <span className="settings-nav-me-name">{user.name}</span>
              <span className="settings-nav-me-email">{user.email}</span>
            </span>
          </div>
          {/* Only tabs (and presentational group wrappers) inside the tablist; the headings label their groups. */}
          <div role="tablist" aria-orientation={narrow ? 'horizontal' : 'vertical'} aria-label={m.settings.nav} onKeyDown={onKey} className="settings-nav-tabs">
            {groups.map((g) => (
              <div key={g.label} className="settings-nav-group" role="presentation">
                <div className="settings-nav-heading" role="presentation" aria-hidden>
                  {g.label}
                </div>
                {g.items.map((item) => (
                  <button
                    key={item.tab}
                    id={`${id}-${item.tab}`}
                    type="button"
                    role="tab"
                    aria-selected={tab === item.tab}
                    aria-controls={`${id}-panel`}
                    tabIndex={tab === item.tab ? 0 : -1}
                    className={`settings-nav-item${tab === item.tab ? ' active' : ''}`}
                    onClick={() => openSettings(item.tab)}
                  >
                    <span className="settings-nav-icon" aria-hidden>
                      {item.icon}
                    </span>
                    {m.settings.tabs[item.tab]}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
        <div className="settings-content" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`} tabIndex={-1}>
          {tab === 'workspace' && <WorkspaceGeneral />}
          {tab === 'account' && <Account user={user} />}
          {tab === 'preferences' && <Preferences user={user} />}
          {tab === 'connections' && <Tokens />}
          {tab === 'people' && <Members me={user} />}
          {tab === 'teamspaces' && <TeamspacesList />}
          {tab === 'import' && <ImportPanel />}
          {tab === 'backups' && <BackupsPanel />}
        </div>
      </div>
    </Modal>
  );
}
