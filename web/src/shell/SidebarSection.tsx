import { Plus } from 'lucide-react';
import type { DragEvent, ReactNode } from 'react';
import { useT } from '../i18n';
import { collapsedSections, toggleSection } from './sidebar-prefs';

// A sidebar section (Favoriler, Teamspace'ler, Paylaşılanlar, Özel): a small
// grey header that collapses the section when clicked, with a hover "+".

export function SidebarSection(props: {
  id: string;
  label: string;
  onAdd?: () => void;
  /** Name of the hover "+" (default: Sayfa ekle). */
  addLabel?: string;
  /** Dropping a page on the header (e.g. into Private). */
  onDragOver?: (e: DragEvent<HTMLDivElement>) => void;
  onDrop?: (e: DragEvent<HTMLDivElement>) => void;
  dropping?: boolean;
  /** A control under the tree (e.g. "Teamspace'lere göz at"): outside role="tree", which holds tree items only. */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const m = useT();
  const { id, label, onAdd, addLabel, onDragOver, onDrop, dropping, footer, children } = props;
  const collapsed = !!collapsedSections.use()[id];
  return (
    <section className="sidebar-section" data-testid={`section-${id}`} aria-label={label}>
      <div className={`section-header${dropping ? ' drop-inside' : ''}`} onDragOver={onDragOver} onDrop={onDrop}>
        <button type="button" className="section-title" aria-expanded={!collapsed} onClick={() => toggleSection(id)}>
          {label}
        </button>
        {onAdd && (
          <span className="row-actions">
            <button type="button" className="row-button" aria-label={addLabel ?? m.sidebar.addPage} title={addLabel ?? m.sidebar.addPage} onClick={onAdd}>
              <Plus size={16} />
            </button>
          </span>
        )}
      </div>
      {!collapsed && (
        <>
          <div className="section-body" role="tree" aria-label={label}>
            {children}
          </div>
          {footer}
        </>
      )}
    </section>
  );
}
