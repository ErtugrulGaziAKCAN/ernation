import { normalizeForSearch } from '@ernation/shared';
import { Table2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { TreePage } from '../api';
import { useT } from '../i18n';
import { PageIcon } from '../page/PageIcon';
import type { Model } from '../shell/tree-model';
import { Popover, type Anchor } from '../ui/Popover';

// "/Bağlantılı görünüm" (Plan 5 Task 10, Notion "Linked view of database"): "Bir veritabanı
// seçin", the databases this person can see (the sidebar tree's), filtered by title as they type
// (folded case and Turkish letters); ↑/↓ and Enter work from the search box. The pick becomes a
// linked view block of that database (POST /api/linked-views, actions.ts).

const MAX_SHOWN = 50;

export function LinkedViewPicker({ anchor, model, onPick, onClose }: { anchor: Anchor; model: Model; onPick: (db: TreePage) => void; onClose: () => void }) {
  const m = useT();
  const t = m.database.inline;
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const all = useMemo(
    () => [...model.byId.values()].filter((p) => p.kind === 'database').sort((a, b) => (a.title || m.untitled).localeCompare(b.title || m.untitled, 'tr')),
    [model, m],
  );
  const needle = normalizeForSearch(q.trim());
  const shown = (needle ? all.filter((p) => normalizeForSearch(p.title || m.untitled).includes(needle)) : all).slice(0, MAX_SHOWN);
  const pick = (p: TreePage | undefined) => {
    if (!p) return;
    onClose();
    onPick(p);
  };
  return (
    <Popover anchor={anchor} onClose={onClose} width={320} label={t.pickerTitle}>
      <div className="move-picker" data-testid="linked-view-picker">
        <div className="menu-heading">{t.pickerTitle}</div>
        <input
          autoFocus
          className="text-input"
          aria-label={t.pickerSearch}
          placeholder={t.pickerSearch}
          value={q}
          role="combobox"
          aria-expanded
          aria-controls="linked-view-list"
          aria-activedescendant={shown[active] ? `linked-view-${active}` : undefined}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              if (shown.length) setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length);
            } else if (e.key === 'Enter') {
              e.preventDefault();
              pick(shown[active]);
            }
          }}
        />
        <div className="move-list" id="linked-view-list" role="listbox" aria-label={t.pickerTitle}>
          {shown.length === 0 && <div className="menu-empty">{t.pickerEmpty}</div>}
          {shown.map((p, i) => (
            <button
              key={p.id}
              id={`linked-view-${i}`}
              data-page-id={p.id}
              type="button"
              role="option"
              aria-selected={i === active}
              className={`menu-item${i === active ? ' active' : ''}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(p)}
            >
              <span className="menu-icon">
                <PageIcon icon={p.icon} size={16} fallback={<Table2 size={16} />} />
              </span>
              <span className="menu-label">{p.title || m.untitled}</span>
            </button>
          ))}
        </div>
      </div>
    </Popover>
  );
}
