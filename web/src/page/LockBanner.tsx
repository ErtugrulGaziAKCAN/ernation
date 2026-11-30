import { Lock } from 'lucide-react';
import type { PageDetail } from '../api';
import { useT } from '../i18n';
import { canEdit, canEditContent } from '../shell/tree-model';
import { savePage, unlockForMe } from './page-state';

// "Bu sayfa kilitli." above a locked page's body (parity 2.17): "Bana aç" lets this tab edit
// (in memory; everyone else stays locked), "Herkese aç" unlocks the page (PATCH locked:false,
// `edit` and above). The lock is not a security control: the room does not enforce it.

export function LockBanner({ page }: { page: PageDetail }) {
  const m = useT();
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
