import { normalizeForSearch } from '@ernation/shared';
import { FileText, Lock } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import type { ParentRef, TreePage } from '../api';
import { useT } from '../i18n';
import { Popover, type Anchor } from '../ui/Popover';
import { movePage } from './actions';
import { TeamspaceIcon } from './TeamspaceIcon';
import { canEdit, canEditContent, isWithin, type Model } from './tree-model';
import { PageIcon } from '../page/PageIcon';

// "Taşı": pick a new parent — a teamspace, the private section, or a page
// (not the page itself, one below it, or its current parent). The editor's
// page pickers (a block's "Taşı", "Sayfaya bağlantı") use the same list.

type Dest = { key: string; label: string; icon: ReactNode; parent: ParentRef };

export function MovePicker({ anchor, page, model, meId, onClose }: { anchor: Anchor; page: TreePage; model: Model; meId: string; onClose: () => void }) {
  const m = useT();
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
      out.push(pageDest(p, m.untitled));
    }
    return out;
  }, [model, page, meId, m]);
  return (
    <DestinationPicker
      anchor={anchor}
      dests={dests}
      label={m.move.title}
      placeholder={m.move.placeholder}
      onClose={onClose}
      onPick={(d) => void movePage(page.id, d.parent)}
    />
  );
}

/**
 * "İçe aktar › Nereye?" (Plan 6 Task 10): where imported pages or a CSV's database go — a
 * teamspace, the private section, or a page whose body this person may write (`edit_content`).
 * The tree does not hold the lock: the import window refuses a locked page when it is picked.
 */
export function TargetPicker({ anchor, model, meId, onPick, onClose }: { anchor: Anchor; model: Model; meId: string; onPick: (parent: ParentRef, label: string) => void; onClose: () => void }) {
  const m = useT();
  const dests = useMemo<Dest[]>(() => {
    const out: Dest[] = [{ key: 'private', label: m.sidebar.private, icon: <Lock size={16} />, parent: { kind: 'private', id: meId } }];
    for (const t of model.teamspaces) out.push({ key: `ts:${t.id}`, label: t.name, icon: <TeamspaceIcon name={t.name} icon={t.icon} size={18} />, parent: { kind: 'teamspace', id: t.id } });
    for (const p of model.byId.values()) if (p.kind === 'page' && canEditContent(p)) out.push(pageDest(p, m.untitled));
    return out;
  }, [model, meId, m]);
  return <DestinationPicker anchor={anchor} dests={dests} label={m.importer.where} placeholder={m.move.placeholder} onClose={onClose} onPick={(d) => onPick(d.parent, d.label)} />;
}

const pageDest = (p: TreePage, untitled: string): Dest => ({
  key: p.id,
  label: p.title || untitled,
  icon: <PageIcon icon={p.icon} size={16} fallback={<FileText size={16} />} />,
  parent: { kind: 'page', id: p.id },
});

/**
 * A page from the tree (only pages the reader sees: the server masks the tree) for the editor:
 * "Taşı" of a block (pages whose body this person may write, `writable`) and "Sayfaya bağlantı"
 * (any page); and for the tab strip's "+" (TabPicker.tsx), which lists `recent` pages (ids,
 * newest first) under a heading while nothing is typed. `exclude` is left out (the page itself).
 */
export function PagePicker(props: {
  anchor: Anchor;
  model: Model;
  label: string;
  placeholder: string;
  exclude?: string;
  writable?: boolean;
  recent?: { heading: string; ids: string[] };
  none?: string;
  onPick: (page: TreePage) => void;
  onClose: () => void;
}) {
  const m = useT();
  const { model, exclude, writable, recent } = props;
  const dests = useMemo<Dest[]>(() => {
    const out: Dest[] = [];
    for (const p of model.byId.values()) {
      if (p.kind === 'row' || p.id === exclude) continue;
      if (writable && (p.kind !== 'page' || !canEditContent(p))) continue;
      out.push(pageDest(p, m.untitled));
    }
    return out;
  }, [model, exclude, writable, m]);
  const initial = useMemo(() => {
    if (!recent) return undefined;
    const byKey = new Map(dests.map((d) => [d.key, d]));
    const list = recent.ids.flatMap((id) => byKey.get(id) ?? []);
    return list.length ? { heading: recent.heading, dests: list } : undefined;
  }, [recent, dests]);
  return (
    <DestinationPicker
      anchor={props.anchor}
      dests={dests}
      initial={initial}
      label={props.label}
      placeholder={props.placeholder}
      none={props.none}
      onClose={props.onClose}
      onPick={(d) => {
        const page = model.byId.get(d.key);
        if (page) props.onPick(page);
      }}
    />
  );
}

/**
 * The searchable list of destinations the pickers draw (↑/↓ and Enter work from the search box,
 * Escape closes). `initial`, when given, is what an empty search shows, under its heading.
 */
function DestinationPicker(props: {
  anchor: Anchor; dests: Dest[]; initial?: { heading: string; dests: Dest[] }; label: string; placeholder: string; none?: string;
  onPick: (d: Dest) => void; onClose: () => void;
}) {
  const m = useT();
  const { anchor, dests, initial, label, placeholder, onPick, onClose } = props;
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const needle = normalizeForSearch(q);
  const heading = !needle ? initial?.heading : undefined;
  const shown = (needle ? dests.filter((d) => normalizeForSearch(d.label).includes(needle)) : initial?.dests ?? dests).slice(0, 50);
  const pick = (d: Dest | undefined) => {
    if (!d) return;
    onClose();
    onPick(d);
  };

  return (
    <Popover anchor={anchor} onClose={onClose} width={320} label={label}>
      <div className="move-picker">
        <input
          autoFocus
          className="text-input"
          aria-label={label}
          placeholder={placeholder}
          value={q}
          role="combobox"
          aria-expanded={shown.length > 0}
          aria-controls="move-picker-list"
          aria-activedescendant={shown[active] ? `move-dest-${active}` : undefined}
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
        {heading && (
          <div className="menu-heading" id="move-picker-heading">
            {heading}
          </div>
        )}
        {/* The "no results" line stays outside the listbox: a listbox holds only options (axe aria-required-children). */}
        {/* Mounted from the start, so screen readers announce the text when it appears. */}
        <div role="status" className={shown.length === 0 ? 'menu-empty' : undefined}>
          {shown.length === 0 ? props.none ?? m.move.none : null}
        </div>
        <div className="move-list" id="move-picker-list" role="listbox" aria-label={heading ?? label} hidden={shown.length === 0}>
          {shown.map((d, i) => (
            <button
              key={d.key}
              id={`move-dest-${i}`}
              type="button"
              role="option"
              aria-selected={i === active}
              className={`menu-item${i === active ? ' active' : ''}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(d)}
            >
              <span className="menu-icon">{d.icon}</span>
              {/* The tooltip shows a title cut by the ellipsis; on the label, it is not read twice. */}
              <span className="menu-label" title={d.label}>
                {d.label}
              </span>
            </button>
          ))}
        </div>
      </div>
    </Popover>
  );
}
