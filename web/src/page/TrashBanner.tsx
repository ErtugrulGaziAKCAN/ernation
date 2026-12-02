import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import type { PageDetail } from '../api';
import { useT } from '../i18n';
import { navigate } from '../router';
import { purgePage, restorePage } from '../shell/actions';
import { canEditContent } from '../shell/tree-model';
import { PurgeConfirm } from '../shell/TrashPanel';
import { loadPage } from './page-state';

// "Bu sayfa çöp kutusunda." over a page opened from the trash (Notion's red banner, Plan 6 Task
// 13): the page stays read-only; "Geri yükle" brings it back where it was and "Kalıcı olarak sil"
// deletes it for good after the trash's own confirmation (it cannot be undone). The buttons follow
// the trash's rights (worker pages/write.ts): `full` restores and deletes a page; a database row
// comes back with `edit_content` and is deleted for good only with its database. Anyone else who
// can read the page sees the banner alone. The server checks the same and says why it refused.

export function TrashBanner({ page }: { page: PageDetail }) {
  const m = useT();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const row = page.kind === 'row';
  const canRestore = row ? canEditContent(page) : page.level === 'full';
  const canPurge = !row && page.level === 'full';

  const restore = async () => {
    setBusy(true);
    // The page is read again: it is live now, so it takes edits (its room says so too).
    if (await restorePage(page.id)) await loadPage(page.id);
    setBusy(false);
  };
  const purge = async () => {
    // The page is left first, so its editor gives its room back before the room is deleted (an
    // open room would try to reconnect to a page that is gone); a refusal opens it again.
    const back = location.pathname + location.search;
    flushSync(() => navigate('/', { replace: true }));
    if (!(await purgePage(page.id))) navigate(back, { replace: true });
  };

  return (
    <div className="trash-banner" role="status" data-testid="trash-banner">
      <Trash2 size={16} aria-hidden />
      <span className="trash-banner-text">{m.page.inTrash}</span>
      {canRestore && (
        <button type="button" className="trash-banner-button" disabled={busy} onClick={() => void restore()}>
          {m.trash.restore}
        </button>
      )}
      {canPurge && (
        <button type="button" className="trash-banner-button" disabled={busy} onClick={() => setConfirm(true)}>
          {m.trash.deleteForever}
        </button>
      )}
      {confirm && (
        <PurgeConfirm
          title={page.title || m.untitled}
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            void purge();
          }}
        />
      )}
    </div>
  );
}
