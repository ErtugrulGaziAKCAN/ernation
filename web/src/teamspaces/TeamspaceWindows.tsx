import { CreateTeamspace } from './CreateTeamspace';
import { TeamspaceBrowser } from './TeamspaceBrowser';
import { TeamspaceSettings } from './TeamspaceSettings';
import { openTeamspaceView, useTeamspaceView } from './teamspace-ui';

// The open teamspace window, if any (one at a time).

export function TeamspaceWindows({ meId }: { meId: string }) {
  const view = useTeamspaceView();
  const close = () => openTeamspaceView(null);
  if (view?.kind === 'browse') return <TeamspaceBrowser onClose={close} />;
  if (view?.kind === 'create') return <CreateTeamspace onClose={close} />;
  if (view?.kind === 'settings') return <TeamspaceSettings key={view.id} id={view.id} meId={meId} onClose={close} />;
  return null;
}
