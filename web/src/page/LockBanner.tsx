import { Lock } from 'lucide-react';
import type { PageDetail } from '../api';
import { useT } from '../i18n';
import { canEdit, canEditContent } from '../shell/tree-model';
import { savePage, unlockForMe } from './page-state';

// "Bu sayfa kilitli." above a locked page's body (parity 2.17): "Bana aç" lets this tab edit
// (in memory; everyone else stays locked), "Herkese aç" unlocks the page (PATCH locked:false,
// `edit` and above). The lock is not a security control: the room does not enforce it.

// A database's variant (Plan 5 Task 9, F32), under its title: views and properties cannot change
// while rows stay editable, which the server enforces; only full access unlocks it here.

// The import variant (Plan 8 Task 1): a page, database or row the open Notion import made is
// read-only for everyone until the move ends (the server answers 409 import_locked); nothing here
// unlocks it.

export function LockBanner({ page, database = false, imported = false }: { page: PageDetail; database?: boolean; imported?: boolean }) {
  const m = useT();
  if (imported) {
    return (
      <div className="editor-banner lock-banner" role="status" data-testid="import-banner">
        <Lock size={16} aria-hidden />
        <span className="lock-banner-text">{m.editor.imported}</span>
      </div>
    );
  }
  if (database) {
    return (
      <div className="editor-banner lock-banner" role="status" data-testid="lock-banner">
        <Lock size={16} aria-hidden />
        <span className="lock-banner-text">{m.editor.databaseLocked}</span>
        {page.level === 'full' && !page.trashed_at && (
          <button type="button" className="lock-button" onClick={() => void savePage(page.id, { locked: false })}>
            {m.database.settings.unlock}
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="editor-banner lock-banner" role="status" data-testid="lock-banner">
      <Lock size={16} aria-hidden />
      <span className="lock-banner-text">{m.editor.locked}</span>
      {canEditContent(page) && (
        <button type="button" className="lock-button" onClick={() => unlockForMe(page.id)}>
          {m.editor.unlockForMe}
        </button>
      )}
      {canEdit(page) && (
        <button type="button" className="lock-button" onClick={() => void savePage(page.id, { locked: false })}>
          {m.editor.unlockForEveryone}
        </button>
      )}
    </div>
  );
}
