import { FileQuestion, SquarePen } from 'lucide-react';
import type { User } from '../api';
import { tr } from '../i18n/tr';
import { navigate } from '../router';
import { createPage } from '../shell/actions';

// The views a tab shows when it has no page to show: home, not found.

export function NotFoundView() {
  return (
    <div className="state-view" data-testid="page-not-found">
      <FileQuestion size={40} strokeWidth={1.4} />
      <div className="empty-title">{tr.page.notFound}</div>
      <div className="empty-hint">{tr.page.notFoundHint}</div>
      <button type="button" className="secondary-button" onClick={() => navigate('/')}>
        {tr.page.goHome}
      </button>
    </div>
  );
}

export function HomeView({ user }: { user: User }) {
  return (
    <div className="page-scroll" data-testid="home-view">
      <div className="page-frame">
        <div className="page-column home-column" data-testid="page-column">
          <h1 className="home-greeting">{tr.home.greeting(user.name)}</h1>
          {user.role !== 'guest' && (
            <button type="button" className="secondary-button" onClick={() => void createPage({ kind: 'private', id: user.id })}>
              <SquarePen size={16} /> {tr.home.newPage}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
