import { FileQuestion, SquarePen } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import type { User } from '../api';
import { useT } from '../i18n';
import { navigate } from '../router';
import { createPage, creatingPage } from '../shell/actions';

// The views a tab shows when it has no page to show: home, not found.

export function NotFoundView() {
  const m = useT();
  return (
    <div className="state-view" data-testid="page-not-found">
      <FileQuestion size={40} strokeWidth={1.4} />
      <div className="empty-title">{m.page.notFound}</div>
      <div className="empty-hint">{m.page.notFoundHint}</div>
      <button type="button" className="secondary-button" onClick={() => navigate('/')}>
        {m.page.goHome}
      </button>
    </div>
  );
}

export function HomeView({ user }: { user: User }) {
  const m = useT();
  // While a page is being made the button waits (a second press would make a second page); what
  // is typed meanwhile goes to the new page's title (shell/actions.ts createPage).
  const busy = useSyncExternalStore(creatingPage.subscribe, creatingPage.get, creatingPage.get);
  return (
    <div className="page-scroll" data-testid="home-view">
      <div className="page-frame">
        <div className="page-column home-column" data-testid="page-column">
          <h1 className="home-greeting">{m.home.greeting(user.name)}</h1>
          {user.role !== 'guest' && (
            <button
              type="button"
              className="secondary-button"
              aria-disabled={busy}
              aria-busy={busy}
              onClick={() => {
                if (!busy) void createPage({ kind: 'private', id: user.id });
              }}
            >
              <SquarePen size={16} /> {m.home.newPage}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
