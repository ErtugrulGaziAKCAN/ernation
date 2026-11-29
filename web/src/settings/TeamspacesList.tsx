import { Plus, Settings } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api, type TeamspaceInfo } from '../api';
import { useT } from '../i18n';
import { TeamspaceIcon } from '../shell/TeamspaceIcon';
import { ACCESS_ICON } from '../teamspaces/AccessChoice';
import { openTeamspaceView, useTeamspaceView } from '../teamspaces/teamspace-ui';
import '../teamspaces/teamspaces.css';
import { SettingsHeading } from './SettingsParts';

// Teamspace'ler: the teamspaces the caller can see, with access type and
// membership; "Ayarlar" opens that teamspace's settings window over this one
// (Task 12's window), "Yeni teamspace" its create window.

export function TeamspacesList() {
  const m = useT();
  const [list, setList] = useState<TeamspaceInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const view = useTeamspaceView();
  const load = useCallback(async () => {
    try {
      setList(await api.teamspaces());
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  // Reload when a teamspace window on top closes (it may have renamed, archived or created one).
  useEffect(() => {
    if (view === null) void load();
  }, [load, view]);

  return (
    <div className="settings-page" data-testid="settings-teamspaces">
      <SettingsHeading>{m.settings.tabs.teamspaces}</SettingsHeading>
      <div className="settings-inline-form">
        <p className="settings-row-hint settings-grow">{m.settings.teamspacesHint}</p>
        <button type="button" className="secondary-button small" onClick={() => openTeamspaceView({ kind: 'create' })}>
          <Plus size={14} />
          {m.settings.newTeamspace}
        </button>
      </div>
      {error && <p className="form-error">{error}</p>}
      {list && list.length === 0 && <p className="settings-empty">{m.teamspace.empty}</p>}
      <div className="settings-list" role="list" aria-label={m.settings.tabs.teamspaces}>
        {list?.map((ts) => {
          const Icon = ACCESS_ICON[ts.access];
          return (
            <div key={ts.id} className="settings-list-row" role="listitem" data-testid="settings-teamspace" data-name={ts.name}>
              <TeamspaceIcon name={ts.name} icon={ts.icon} size={24} />
              <span className="settings-list-text">
                <span className="settings-list-name">
                  {ts.name}
                  {ts.is_default === 1 && <span className="ts-badge">{m.teamspace.defaultBadge}</span>}
                  {ts.archived_at !== null && <span className="ts-badge">{m.teamspace.archivedBadge}</span>}
                </span>
                <span className="settings-list-detail settings-inline-icon">
                  <Icon size={12} />
                  {m.teamspace.accessKinds[ts.access]}
                  {ts.role !== null ? ` · ${m.settings.memberOf}` : ''}
                </span>
              </span>
              <button type="button" className="secondary-button small" aria-label={m.settings.openTeamspace(ts.name)} onClick={() => openTeamspaceView({ kind: 'settings', id: ts.id })}>
                <Settings size={14} />
                {m.teamspace.settings}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
