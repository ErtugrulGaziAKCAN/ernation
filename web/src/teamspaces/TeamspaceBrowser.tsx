import { Plus, Settings } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api, type TeamspaceInfo } from '../api';
import { useT } from '../i18n';
import { TeamspaceIcon } from '../shell/TeamspaceIcon';
import { refreshTree } from '../shell/tree-store';
import { Modal } from '../ui/Modal';
import { toast } from '../ui/toast';
import { ACCESS_ICON } from './AccessChoice';
import { openTeamspaceView } from './teamspace-ui';
import './teamspaces.css';

// "Teamspace'lere göz at": every teamspace the caller may see (open and
// closed ones, private ones they belong to), with Katıl on open ones they are
// not in, and the way to each one's settings and to a new teamspace.

export function TeamspaceBrowser({ onClose }: { onClose: () => void }) {
  const m = useT();
  const [list, setList] = useState<TeamspaceInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await api.teamspaces());
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const join = async (id: string) => {
    try {
      await api.joinTeamspace(id);
    } catch (e) {
      toast((e as Error).message || m.unexpected);
    }
    await Promise.all([load(), refreshTree({ masking: true })]);
  };

  return (
    <Modal label={m.teamspace.browse} onClose={onClose} searchOver>
      <div className="modal-body">
        <div className="ts-browse-top">
          <p className="ts-hint">{m.teamspace.browseHint}</p>
          <button type="button" className="secondary-button small" onClick={() => openTeamspaceView({ kind: 'create' })}>
            <Plus size={16} />
            {m.teamspace.create}
          </button>
        </div>
        {error && <p className="form-error">{error}</p>}
        {list && list.length === 0 && <p className="ts-hint">{m.teamspace.empty}</p>}
        <div className="ts-browse-list" role="list">
          {list?.map((ts) => {
            const Icon = ACCESS_ICON[ts.access];
            return (
              <div key={ts.id} className="ts-browse-row" role="listitem" data-testid="ts-browse-row" data-name={ts.name}>
                <span className="ts-browse-icon">
                  <TeamspaceIcon name={ts.name} icon={ts.icon} size={28} />
                </span>
                <span className="ts-browse-text">
                  <span className="ts-browse-name">
                    {ts.name}
                    {ts.is_default === 1 && <span className="ts-badge">{m.teamspace.defaultBadge}</span>}
                    {ts.archived_at !== null && <span className="ts-badge">{m.teamspace.archivedBadge}</span>}
                  </span>
                  <span className="ts-browse-detail">
                    <Icon size={12} />
                    {m.teamspace.accessKinds[ts.access]}
                    {ts.description ? ` · ${ts.description}` : ''}
                  </span>
                </span>
                {ts.role !== null ? (
                  <span className="ts-joined">{m.teamspace.joined}</span>
                ) : (
                  ts.access === 'open' &&
                  ts.archived_at === null && (
                    <button type="button" className="primary-button small" onClick={() => void join(ts.id)}>
                      {m.teamspace.join}
                    </button>
                  )
                )}
                <button
                  type="button"
                  className="icon-button"
                  aria-label={m.teamspace.settings}
                  title={m.teamspace.settings}
                  onClick={() => openTeamspaceView({ kind: 'settings', id: ts.id })}
                >
                  <Settings size={16} />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}
