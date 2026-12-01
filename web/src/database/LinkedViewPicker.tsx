import { normalizeForSearch } from '@ernation/shared';
import { Table2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api, type TreePage } from '../api';
import { useT } from '../i18n';
import { PageIcon } from '../page/PageIcon';
import type { Model } from '../shell/tree-model';
import { Popover, type Anchor } from '../ui/Popover';

// "/Bağlantılı görünüm" (Plan 5 Task 10, Notion "Linked view of database"): "Bir veritabanı
// seçin", the databases this person can see (the sidebar tree's), filtered by title as they type
// (folded case and Turkish letters); ↑/↓ and Enter work from the search box. A database the tree
// does not hold (one below a row page) is reached by pasting its address or id: it is read and
// offered when this person can see it (review M9). The pick becomes a linked view block of that
// database (POST /api/linked-views, actions.ts).

const MAX_SHOWN = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The page id in a pasted ErNation address (`…/p/<id>`, with or without a view or anchor) or a bare id; null otherwise. */
export function pastedPageId(text: string): string | null {
  const t = text.trim();
  if (UUID.test(t)) return t.toLowerCase();
  const m = /\/p\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i.exec(t);
  return m ? m[1]!.toLowerCase() : null;
}

export function LinkedViewPicker({ anchor, model, onPick, onClose }: { anchor: Anchor; model: Model; onPick: (db: TreePage) => void; onClose: () => void }) {
  const m = useT();
  const t = m.database.inline;
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const all = useMemo(
    () => [...model.byId.values()].filter((p) => p.kind === 'database').sort((a, b) => (a.title || m.untitled).localeCompare(b.title || m.untitled, 'tr')),
    [model, m],
  );
  // A pasted address of a database the tree does not hold: read it (it shows only when visible).
  const pasted = pastedPageId(q);
  const [outside, setOutside] = useState<TreePage | null>(null);
  useEffect(() => {
    setOutside(null);
    if (!pasted || model.byId.has(pasted)) return;
    let live = true;
    api.database(pasted).then(
      (d) => live && setOutside({ id: d.id, title: d.title, icon: d.icon, kind: 'database' } as TreePage),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [pasted, model]);
  const needle = normalizeForSearch(q.trim());
  const shown = pasted
    ? [...(model.byId.get(pasted)?.kind === 'database' ? [model.byId.get(pasted)!] : []), ...(outside ? [outside] : [])]
    : (needle ? all.filter((p) => normalizeForSearch(p.title || m.untitled).includes(needle)) : all).slice(0, MAX_SHOWN);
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
