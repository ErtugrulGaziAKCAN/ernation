import { normalizeForSearch } from '@ernation/shared';
import { FileText, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, type TrashPage } from '../api';
import { useT } from '../i18n';
import { Modal } from '../ui/Modal';
import { Popover, type Anchor } from '../ui/Popover';
import { purgePage, restorePage } from './actions';
import type { Model } from './tree-model';
import { PageIcon } from '../page/PageIcon';

// Çöp kutusu: trashed pages (a trashed subtree is listed by its top page),
// searchable, each with "Geri yükle" and "Kalıcı olarak sil" (after a confirmation: it cannot be
// undone). The server lists only pages the reader has `full` on, the level both need. Pages are
// deleted for good after 30 days anyway. The list is read again when the tree changes, so a page
// restored or deleted for good by someone else leaves it.

export function TrashPanel({ anchor, model, onClose }: { anchor: Anchor; model: Model; onClose: () => void }) {
  const m = useT();
  const [pages, setPages] = useState<TrashPage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [confirm, setConfirm] = useState<TrashPage | null>(null);

  // Bumped to read the list again (a refused restore or delete: what the server holds now, never an older copy).
  const [reads, setReads] = useState(0);
  useEffect(() => {
    let live = true;
    api.trash().then(
      (p) => live && (setPages(p), setError(null)),
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [model, reads]);

  const where = (p: TrashPage) => {
    if (p.parent_kind === 'page' && p.parent_id) return model.byId.get(p.parent_id)?.title || m.untitled;
    if (p.space_kind === 'private') return m.trash.inPrivate;
    return model.teamspaces.find((t) => t.id === p.space_id)?.name ?? '';
  };
  const needle = normalizeForSearch(q);
  const shown = (pages ?? []).filter((p) => !needle || normalizeForSearch(p.title).includes(needle));

  /** Takes the row out at once; when the server refused, the list is read again (a copy from before could be staler than one read since). */
  const without = async (id: string, run: (id: string) => Promise<boolean>) => {
    setPages((list) => list?.filter((x) => x.id !== id) ?? null);
    if (!(await run(id))) setReads((n) => n + 1);
  };

  return (
    <Popover anchor={anchor} onClose={onClose} placement="right-start" width={414} label={m.trash.title} sheet="full" className="trash-panel">
      <input autoFocus className="text-input" placeholder={m.trash.filter} aria-label={m.trash.filter} value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="trash-list">
        {error && <div className="menu-empty">{error}</div>}
        {!error && pages === null && <div className="menu-empty">{m.loading}</div>}
        {pages !== null && shown.length === 0 && <div className="menu-empty">{m.trash.empty}</div>}
        {shown.map((p) => (
          <div key={p.id} className="trash-item" data-testid="trash-item">
            <span className="menu-icon"><PageIcon icon={p.icon} size={16} fallback={<FileText size={16} />} /></span>
            <span className="trash-text">
              <span className="trash-title">{p.title || m.untitled}</span>
              <span className="trash-where">{where(p)}</span>
            </span>
            <button type="button" className="icon-button" aria-label={m.trash.restore} title={m.trash.restore} onClick={() => void without(p.id, restorePage)}>
              <RotateCcw size={16} />
            </button>
            <button type="button" className="icon-button" aria-label={m.trash.deleteForever} title={m.trash.deleteForever} onClick={() => setConfirm(p)}>
              <Trash2 size={16} />
            </button>
          </div>
        ))}
      </div>
      <div className="trash-note">{m.trash.note}</div>
      {confirm && (
        <PurgeConfirm
          title={confirm.title || m.untitled}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            setConfirm(null);
            void without(confirm.id, purgePage);
          }}
        />
      )}
    </Popover>
  );
}

/**
 * "Kalıcı olarak silinsin mi?": it cannot be undone, and the encrypted nightly backups keep the page
 * for up to 6 months (Plan 9, F33). Escape, the backdrop and Vazgeç keep the page.
 */
export function PurgeConfirm({ title, onCancel, onConfirm }: { title: string; onCancel: () => void; onConfirm: () => void }) {
  const m = useT();
  return (
    <Modal label={m.trash.confirmTitle} onClose={onCancel} className="narrow">
      <div className="modal-body" data-testid="purge-confirm">
        <p className="modal-text">{m.trash.confirmBody(title)}</p>
        <p className="modal-text purge-confirm-backups" data-testid="purge-confirm-backups">{m.trash.confirmBackups}</p>
        <div className="modal-actions">
          <button type="button" className="secondary-button" onClick={onCancel}>
            {m.trash.cancel}
          </button>
          <button type="button" className="primary-button danger-fill" onClick={onConfirm}>
            {m.trash.confirm}
          </button>
        </div>
      </div>
    </Modal>
  );
}
