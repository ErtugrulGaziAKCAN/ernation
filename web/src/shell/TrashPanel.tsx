import { normalizeForSearch } from '@ernation/shared';
import { FileText, RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, type TrashPage } from '../api';
import { tr } from '../i18n/tr';
import { Popover, type Anchor } from '../ui/Popover';
import { restorePage } from './actions';
import type { Model } from './tree-model';

// Çöp kutusu: trashed pages (a trashed subtree is listed by its top page),
// searchable, each with "Geri yükle". Pages are deleted for good after 30 days.

export function TrashPanel({ anchor, model, onClose }: { anchor: Anchor; model: Model; onClose: () => void }) {
  const [pages, setPages] = useState<TrashPage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');

  useEffect(() => {
    let live = true;
    api.trash().then(
      (p) => live && setPages(p),
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, []);

  const where = (p: TrashPage) => {
    if (p.parent_kind === 'page' && p.parent_id) return model.byId.get(p.parent_id)?.title || tr.untitled;
    if (p.space_kind === 'private') return tr.trash.inPrivate;
    return model.teamspaces.find((t) => t.id === p.space_id)?.name ?? '';
  };
  const needle = normalizeForSearch(q);
  const shown = (pages ?? []).filter((p) => !needle || normalizeForSearch(p.title).includes(needle));

  return (
    <Popover anchor={anchor} onClose={onClose} placement="right-start" width={414} label={tr.trash.title} className="trash-panel">
      <input autoFocus className="text-input" placeholder={tr.trash.filter} aria-label={tr.trash.filter} value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="trash-list">
        {error && <div className="menu-empty">{error}</div>}
        {!error && pages === null && <div className="menu-empty">{tr.loading}</div>}
        {pages !== null && shown.length === 0 && <div className="menu-empty">{tr.trash.empty}</div>}
        {shown.map((p) => (
          <div key={p.id} className="trash-item" data-testid="trash-item">
            <span className="menu-icon">{p.icon ? <span className="emoji">{p.icon}</span> : <FileText size={16} />}</span>
            <span className="trash-text">
              <span className="trash-title">{p.title || tr.untitled}</span>
              <span className="trash-where">{where(p)}</span>
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label={tr.trash.restore}
              title={tr.trash.restore}
              onClick={async () => {
                const before = pages;
                setPages((list) => list?.filter((x) => x.id !== p.id) ?? null);
                // Put the row back where it was when the restore was refused.
                if (!(await restorePage(p.id))) setPages(before);
              }}
            >
              <RotateCcw size={16} />
            </button>
          </div>
        ))}
      </div>
      <div className="trash-note">{tr.trash.note}</div>
    </Popover>
  );
}
