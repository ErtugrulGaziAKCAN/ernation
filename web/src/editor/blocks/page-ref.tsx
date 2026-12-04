import { FileText } from 'lucide-react';
import { createContext, useContext, useEffect, useMemo, type MouseEvent, type ReactNode } from 'react';
import { useT } from '../../i18n';
import { pagePath } from '../../router';
import { openPage } from '../../shell/actions';
import { useTree } from '../../shell/tree-store';
import { refTitles, useRefAnswers } from './ref-titles-store';
import { isNewTabClick, pageRef, type PageRefPage, type PageRefView } from './logic';
import { PageIcon } from '../../page/PageIcon';

// What the page-aware blocks share: the page the editor shows (the breadcrumb block draws its
// path), and a reference to another page drawn from the tree (page link, subpage, page
// mention): its icon and title, opened on click, in a new tab on ⌘/Ctrl-click or the middle
// button. Titles come from the tree; the ids it lacks (database rows, pages under rows) from
// POST /api/pages/titles (ref-titles.ts: "…" while asking). "Erişilemeyen sayfa" (muted, no link)
// when the route omitted the id: this person cannot see the page, or it is in the trash.

/** The id of the page the editor is showing. */
export const EditorPageContext = createContext<string | null>(null);
export const useEditorPage = () => useContext(EditorPageContext);

/** The tree's pages by id (null while the tree loads), for page references. */
export function useTreePages(): ReadonlyMap<string, PageRefPage> | null {
  const { model } = useTree();
  return model ? (model.byId as ReadonlyMap<string, PageRefPage>) : null;
}

export function usePageRef(pageId: string, label: string): PageRefView {
  const pages = useTreePages();
  const resolved = useRefAnswers();
  // An id the tree lacks (a database row, a page under one) is asked from the route, in a batch (P5b-R46).
  useEffect(() => {
    if (pages && pageId && !pages.has(pageId)) refTitles.want(pageId);
  }, [pages, pageId]);
  return useMemo(() => pageRef(pages, pageId, label, resolved), [pages, pageId, label, resolved]);
}

/** A page icon: its emoji, Lucide icon or image, else the page glyph. */
export function PageGlyph({ icon, size = 18 }: { icon: string | null | undefined; size?: number }) {
  return <PageIcon icon={icon} size={size} emojiClass="ern-page-emoji" hidden fallback={<FileText size={size} aria-hidden />} />;
}

/**
 * Keeps a press on a link inside a block from the editor. ProseMirror handles mousedown on the
 * editor root, after React's capture listener on the app root, and would select the block
 * (⌘/Ctrl-click selects it) and redraw it between mousedown and mouseup, so the click never
 * reaches the link. Stopped in the capture phase, the press is the link's alone.
 */
export const keepPressFromEditor = (e: MouseEvent) => {
  if (e.button === 0 || e.button === 1) e.stopPropagation();
};

/** Opens a page from a click on its reference: in this tab, or a new one for ⌘/Ctrl-click and the middle button. */
export function openFromClick(e: MouseEvent, page: PageRefPage) {
  if (e.button !== 0 && e.button !== 1) return;
  e.preventDefault();
  e.stopPropagation();
  openPage(page.id, { newTab: isNewTabClick(e), title: page.title, icon: page.icon });
}

/** A link to a page with its icon and title; muted "Erişilemeyen sayfa" when the page is out of reach. */
export function PageRefLink(props: { pageId: string; label: string; className: string; extra?: ReactNode; iconSize?: number; testId?: string }) {
  const m = useT();
  const view = usePageRef(props.pageId, props.label);
  if (view.kind === 'missing') {
    return (
      <span className={`${props.className} ern-page-missing`} data-testid={props.testId} data-state="missing">
        <span className="ern-page-icon">
          <PageGlyph icon={null} size={props.iconSize} />
        </span>
        <span className="ern-page-title">{m.editor.pageUnavailable}</span>
      </span>
    );
  }
  if (view.kind === 'loading') {
    // Until the tree arrives: no title yet (a body names pages by id only, P5b-R45) and no link (the id is unchecked).
    return (
      <span className={props.className} data-testid={props.testId} data-state="loading">
        <span className="ern-page-icon">
          <PageGlyph icon={null} size={props.iconSize} />
        </span>
        <span className="ern-page-title">{view.label || '…'}</span>
      </span>
    );
  }
  const page: PageRefPage = view.page;
  return (
    <a
      className={props.className}
      href={pagePath(page.id)}
      data-testid={props.testId}
      data-state={view.kind}
      draggable={false}
      onClick={(e) => openFromClick(e, page)}
      onAuxClick={(e) => openFromClick(e, page)}
      onMouseDownCapture={keepPressFromEditor}
    >
      <span className="ern-page-icon">
        <PageGlyph icon={page.icon} size={props.iconSize} />
        {props.extra}
      </span>
      <span className="ern-page-title">{page.title || m.untitled}</span>
    </a>
  );
}
