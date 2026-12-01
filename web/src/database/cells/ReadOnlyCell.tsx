import { FileText, Paperclip } from 'lucide-react';
import { useT } from '../../i18n';
import { Avatar } from '../../ui/Avatar';
import type { CellView } from './index';

// How a cell's value looks (CellView, cells/index.ts), in the table and on the row page. With
// `links` false (inside a cell's own edit button) links and files are plain text, so no control
// sits inside another. ReadOnlyCell: formula, rollup, created/edited time and by, unique ID, and
// any value the reader may not change.

export type Place = 'table' | 'page';

const RING = 2 * Math.PI * 7;

export function CellContent({ view, place, links = true, label }: { view: CellView; place: Place; links?: boolean; label: string }) {
  const m = useT();
  switch (view.kind) {
    case 'empty':
      return place === 'page' ? <span className="db-empty">{m.database.empty}</span> : null;
    case 'text':
      return <span className="db-text">{view.text}</span>;
    case 'number':
      return (
        <span className={`db-number${view.bar !== undefined ? ' with-bar' : ''}`}>
          {view.ring !== undefined && (
            <svg className={`db-ring c-${view.color}`} width="18" height="18" viewBox="0 0 18 18" aria-hidden>
              <circle className="db-ring-track" cx="9" cy="9" r="7" />
              <circle className="db-ring-fill" cx="9" cy="9" r="7" strokeDasharray={`${RING * view.ring} ${RING}`} transform="rotate(-90 9 9)" />
            </svg>
          )}
          <span className="db-number-text">{view.text}</span>
          {view.bar !== undefined && (
            <span className="db-bar" aria-hidden>
              <span className={`db-bar-fill c-${view.color}`} style={{ width: `${Math.round(view.bar * 1000) / 10}%` }} />
            </span>
          )}
        </span>
      );
    case 'tags':
      return (
        <span className="db-tags">
          {view.tags.map((t) => (
            <span key={t.id} className={t.className}>
              {t.name}
            </span>
          ))}
        </span>
      );
    case 'people':
      return (
        <span className="db-people">
          {view.people.map((p) => (
            <span key={p.id} className="db-person">
              <Avatar id={p.id} name={p.name || '?'} small />
              {p.name && <span className="db-person-name">{p.name}</span>}
            </span>
          ))}
        </span>
      );
    case 'pages':
      return (
        <span className="db-pages">
          {view.pages.map((p) => (
            <span key={p.id} className="db-page-chip">
              <FileText size={14} aria-hidden />
              <span className="db-page-title">{p.title || m.untitled}</span>
            </span>
          ))}
          {view.hiddenText && <span className="db-muted db-hidden-pages">{view.hiddenText}</span>}
        </span>
      );
    case 'check':
      return <input type="checkbox" className="db-checkbox" checked={view.checked} disabled aria-label={label} readOnly />;
    case 'link':
      return links ? (
        <a className="db-link" href={view.href} target="_blank" rel="noopener noreferrer">
          {view.text}
        </a>
      ) : (
        <span className="db-text db-link-text">{view.text}</span>
      );
    case 'files':
      return (
        <span className="db-files">
          {view.files.map((f, i) =>
            links ? (
              <a key={`${f.url}-${i}`} className="db-file" href={f.url} target="_blank" rel="noopener noreferrer">
                <Paperclip size={14} aria-hidden />
                <span className="db-file-name">{f.name}</span>
              </a>
            ) : (
              <span key={`${f.url}-${i}`} className="db-file">
                <Paperclip size={14} aria-hidden />
                <span className="db-file-name">{f.name}</span>
              </span>
            ),
          )}
        </span>
      );
    case 'restricted':
      return <span className="db-muted db-restricted">{view.text}</span>;
    case 'error':
      return (
        <span className="db-error" title={view.tip}>
          {view.text}
        </span>
      );
  }
}

/** A value nobody writes here: computed, automatic, or beyond the reader's level. */
export function ReadOnlyCell({ view, place, label }: { view: CellView; place: Place; label: string }) {
  return (
    // A grid stop in the table (Table.tsx gives it its tabindex); plain text on the row page.
    <div className="db-cell-static" data-testid="db-cell-value" data-nav="">
      <CellContent view={view} place={place} label={label} />
    </div>
  );
}
