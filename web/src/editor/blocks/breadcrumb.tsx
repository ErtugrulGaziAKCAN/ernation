import { createReactBlockSpec } from '@blocknote/react';
import { Lock } from 'lucide-react';
import { Fragment } from 'react';
import { useT } from '../../i18n';
import { pagePath } from '../../router';
import { TeamspaceIcon } from '../../shell/TeamspaceIcon';
import { ancestors, rootOf } from '../../shell/tree-model';
import { useTree } from '../../shell/tree-store';
import { keepPressFromEditor, openFromClick, PageGlyph, useEditorPage } from './page-ref';

// "Yol" (parity 2.6, breadcrumb): the page's place in the tree as a block — its space, the
// pages above it and the page itself, each page a link (the space has no page of its own).
// It follows the tree: moving the page moves its path, for everyone.

function Breadcrumb() {
  const m = useT();
  const pageId = useEditorPage();
  const { model } = useTree();
  const page = pageId ? model?.byId.get(pageId) : undefined;
  if (!model || !page) return <span className="ern-muted">{m.editor.breadcrumb}</span>;
  const root = rootOf(model, page.id);
  const space =
    root.kind === 'teamspace'
      ? (() => {
          const ts = model.teamspaces.find((t) => t.id === root.id);
          return ts ? { icon: <TeamspaceIcon name={ts.name} icon={ts.icon} size={16} />, label: ts.name } : null;
        })()
      : root.kind === 'private'
        ? { icon: <Lock size={14} aria-hidden />, label: m.sidebar.private }
        : null;
  const pages = [...ancestors(model, page.id), page];
  return (
    <nav className="ern-breadcrumb" aria-label={m.editor.breadcrumb} data-testid="breadcrumb-block">
      {space && (
        <span className="ern-crumb ern-crumb-space">
          <span className="ern-crumb-icon">{space.icon}</span>
          <span className="ern-crumb-label">{space.label}</span>
        </span>
      )}
      {pages.map((p, i) => (
        <Fragment key={p.id}>
          {(space || i > 0) && <span className="ern-crumb-sep" aria-hidden>/</span>}
          <a className="ern-crumb" href={pagePath(p.id)} draggable={false} aria-current={p.id === page.id ? 'page' : undefined} onClick={(e) => openFromClick(e, p)} onAuxClick={(e) => openFromClick(e, p)} onMouseDownCapture={keepPressFromEditor}>
            <span className="ern-crumb-icon"><PageGlyph icon={p.icon} size={14} /></span>
            <span className="ern-crumb-label">{p.title || m.untitled}</span>
          </a>
        </Fragment>
      ))}
    </nav>
  );
}

export const breadcrumb = createReactBlockSpec(
  { type: 'breadcrumb', propSchema: {}, content: 'none' },
  { render: () => <div className="ern-breadcrumb-block" contentEditable={false}><Breadcrumb /></div> },
)();
