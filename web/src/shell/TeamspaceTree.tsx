import { ChevronRight, MoreHorizontal, Plus, Settings } from 'lucide-react';
import { useState, type DragEvent } from 'react';
import type { Teamspace } from '../api';
import { useT } from '../i18n';
import { openTeamspaceView } from '../teamspaces/teamspace-ui';
import { MenuItem, Popover } from '../ui/Popover';
import { createPage, movePage, useCreatingPage } from './actions';
import { dropOnSpace } from './dnd';
import { acceptsDrag, PageTree, type TreeContext } from './PageTree';
import { endDrag, getDragged, getDraggedRowDb, setHint, useDropHint } from './drag-state';
import { expandedRows, toggleRow } from './sidebar-prefs';
import { TeamspaceIcon } from './TeamspaceIcon';
import { onTreeKey } from './tree-keys';
import { childrenOf, teamspaceKey } from './tree-model';

// One teamspace in the "Teamspace'ler" section: a row that opens to its page
// tree; "+" adds a page at its top level; a page dropped on it moves there.

export function TeamspaceTree({ ts, ctx }: { ts: Teamspace; ctx: Omit<TreeContext, 'section' | 'indent'> }) {
  const m = useT();
  const key = teamspaceKey(ts.id);
  const expanded = !expandedRows.use()[`${key}:closed`];
  const hint = useDropHint(key);
  const pages = childrenOf(ctx.model, key);
  const treeCtx: TreeContext = { ...ctx, section: key, indent: 1 };
  const canAdd = ts.role !== null;
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const addBusy = useCreatingPage({ kind: 'teamspace', id: ts.id });

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!acceptsDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setHint({ key, zone: 'inside' });
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!acceptsDrag(e)) return;
    e.preventDefault();
    const dragged = getDragged()!;
    const rowDb = getDraggedRowDb();
    endDrag();
    const target = dropOnSpace(ctx.model, dragged, { kind: 'teamspace', id: ts.id }, rowDb);
    if (target) void movePage(dragged, target.parent, target.after, { wasRow: rowDb !== null });
  };
  const toggle = () => toggleRow(`${key}:closed`);

  return (
    <div className="tree-node" data-testid="teamspace-row" data-name={ts.name}>
      <div
        className={`row teamspace-row${hint ? ' drop-inside' : ''}`}
        role="treeitem"
        aria-expanded={expanded}
        tabIndex={0}
        onClick={toggle}
        onKeyDown={(e) =>
          onTreeKey(
            e,
            expanded,
            (open) => {
              if (open !== expanded) toggle();
            },
            toggle,
          )
        }
        onDragOver={onDragOver}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHint(null);
        }}
        onDrop={onDrop}
        style={{ paddingLeft: 'var(--sidebar-row-padding)' }}
      >
        <span className="row-icon">
          <span className="row-icon-glyph">
            <TeamspaceIcon name={ts.name} icon={ts.icon} size={20} />
          </span>
          <span className={`row-chevron${expanded ? ' open' : ''}`} aria-hidden>
            <ChevronRight size={16} strokeWidth={2} />
          </span>
        </span>
        <span className="row-title">{ts.name}</span>
        <span className="row-actions">
          <button
            type="button"
            className="row-button"
            aria-label={m.sidebar.teamspaceMore}
            aria-haspopup="menu"
            aria-expanded={!!menu}
            onClick={(e) => {
              e.stopPropagation();
              setMenu(menu ? null : e.currentTarget);
            }}
          >
            <MoreHorizontal size={16} />
          </button>
          {canAdd && (
            <button
              type="button"
              className="row-button"
              aria-label={m.sidebar.addPage}
              aria-busy={addBusy}
              onClick={(e) => {
                e.stopPropagation();
                void createPage({ kind: 'teamspace', id: ts.id });
              }}
            >
              <Plus size={16} />
            </button>
          )}
        </span>
      </div>
      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} role="menu" label={ts.name} width={240}>
          <MenuItem
            icon={<Settings size={16} />}
            label={m.sidebar.teamspaceSettings}
            onSelect={() => {
              setMenu(null);
              openTeamspaceView({ kind: 'settings', id: ts.id });
            }}
          />
        </Popover>
      )}
      {expanded && (
        <div className="children" role="group">
          {pages.length ? (
            <PageTree ctx={treeCtx} ids={pages.map((p) => p.id)} depth={0} />
          ) : (
            <div className="row-empty" style={{ paddingLeft: 'calc(var(--sidebar-row-padding) + var(--sidebar-indent) + var(--sidebar-icon) + 8px)' }}>
              {m.sidebar.noPages}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
