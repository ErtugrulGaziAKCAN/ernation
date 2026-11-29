import { normalizeForSearch } from '@ernation/shared';
import { FileText, Lock } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import type { ParentRef, TreePage } from '../api';
import { useT } from '../i18n';
import { Popover, type Anchor } from '../ui/Popover';
import { movePage } from './actions';
import { TeamspaceIcon } from './TeamspaceIcon';
import { canEdit, isWithin, type Model } from './tree-model';

// "Taşı": pick a new parent — a teamspace, the private section, or a page
// (not the page itself, one below it, or its current parent).

type Dest = { key: string; label: string; icon: ReactNode; parent: ParentRef };

export function MovePicker({ anchor, page, model, meId, onClose }: { anchor: Anchor; page: TreePage; model: Model; meId: string; onClose: () => void }) {
  const m = useT();
  const [q, setQ] = useState('');
  const dests = useMemo<Dest[]>(() => {
    const out: Dest[] = model.teamspaces.map((t) => ({
      key: `ts:${t.id}`,
      label: t.name,
      icon: <TeamspaceIcon name={t.name} icon={t.icon} size={18} />,
      parent: { kind: 'teamspace', id: t.id },
    }));
    out.push({ key: 'private', label: m.sidebar.private, icon: <Lock size={16} />, parent: { kind: 'private', id: meId } });
    for (const p of model.byId.values()) {
      if (p.kind !== 'page' || !canEdit(p) || p.id === page.parent_id || isWithin(model, p.id, page.id)) continue;
      out.push({
        key: p.id,
        label: p.title || m.untitled,
        icon: p.icon ? <span className="emoji">{p.icon}</span> : <FileText size={16} />,
        parent: { kind: 'page', id: p.id },
      });
    }
    return out;
  }, [model, page, meId]);
  const needle = normalizeForSearch(q);
  const shown = needle ? dests.filter((d) => normalizeForSearch(d.label).includes(needle)) : dests;

  return (
    <Popover anchor={anchor} onClose={onClose} width={320} label={m.move.title}>
      <div className="move-picker">
        <input autoFocus className="text-input" aria-label={m.move.title} placeholder={m.move.placeholder} value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="move-list" role="listbox" aria-label={m.move.title}>
          {shown.length === 0 && <div className="menu-empty">{m.move.none}</div>}
          {shown.slice(0, 50).map((d) => (
            <button
              key={d.key}
              type="button"
              role="option"
              aria-selected={false}
              className="menu-item"
              onClick={() => {
                onClose();
                void movePage(page.id, d.parent);
              }}
            >
              <span className="menu-icon">{d.icon}</span>
              <span className="menu-label">{d.label}</span>
            </button>
          ))}
        </div>
      </div>
    </Popover>
  );
}
