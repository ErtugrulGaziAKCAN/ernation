import type { Block, PropertyDef } from '@ernation/shared';
import { FileText } from 'lucide-react';
import { useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import type { DbRow } from '../../api';
import { mediaSrc } from '../../editor/media-url';
import { currentPlatform } from '../../editor/shortcuts';
import { useLocale, useT } from '../../i18n';
import { PageIcon } from '../../page/PageIcon';
import { usePageRef } from '../../editor/blocks/page-ref';
import { cellView, type CellCtx } from '../cells';
import { CellContent } from '../cells/ReadOnlyCell';
import { RowMoreButton } from '../RowActions';
import type { PreviewSource } from './gallery-preview';

// One gallery card (Plan 5 Task 12): the preview on top (gallery-preview.ts; `fit` draws the whole
// image, else it fills the preview), then the page's icon and name (unless the view hides it) and
// the view's shown properties, one line each, read-only, as the table draws them (cells/: masked
// values stay masked, people are named only when the reader may list them). The card is a link to
// the row's page inside a list item, named by the page's name even when the card hides it (review
// I6), so ⌘/Ctrl-click and the middle button open it in a new tab (M6); the gallery handles its
// plain click, keys and drag (Gallery.tsx). Its height is fixed by the gallery (every card of a
// view the same), so the grid's rows are virtual.

export type GalleryCardProps = {
  row: DbRow;
  itemKey: string;
  /** The row page's address (the link's). */
  href: string;
  /** The view's shown properties other than the title, in its order. */
  properties: PropertyDef[];
  ctx: CellCtx;
  showTitle: boolean;
  /** The preview's height in px (0: no preview). */
  previewHeight: number;
  height: number;
  source: PreviewSource;
  /** The content preview's blocks (undefined while they load). */
  blocks: Block[] | undefined;
  fit: boolean;
  dragging: boolean;
  drop: 'before' | 'after' | null;
  /** The card can be dragged (shown in its accessible description). */
  movable: boolean;
  /** A click on the card: the gallery opens a plain click itself and leaves a new-tab click to the link. */
  onOpen(e: MouseEvent<HTMLAnchorElement>): void;
  onKeyDown(e: KeyboardEvent<HTMLAnchorElement>): void;
  onPointerDown?(e: PointerEvent<HTMLAnchorElement>): void;
  /** The card's "⋯" (its row menu, P5-R83 I3), beside the link (a link holds no button); absent when the reader may do nothing there. */
  onMenu?(anchor: HTMLElement): void;
  menuOpen?: boolean;
  onContextMenu?(e: MouseEvent<HTMLAnchorElement>): void;
};

/** The card's move keys on this platform (⌘⇧ on a Mac, Ctrl+Shift elsewhere). */
const moveKeys = () => (currentPlatform() === 'mac' ? 'Meta+Shift+ArrowLeft Meta+Shift+ArrowRight' : 'Control+Shift+ArrowLeft Control+Shift+ArrowRight');

export function GalleryCard(props: GalleryCardProps) {
  const m = useT();
  const { row } = props;
  const title = row.title || m.untitled;
  const classes = ['gallery-card', props.dragging ? 'dragging' : '', props.drop ? `drop-${props.drop}` : ''].filter(Boolean).join(' ');
  return (
    <div role="listitem" className={`gallery-item${props.menuOpen ? ' menu-open' : ''}`} style={{ height: props.height }}>
      <a
        href={props.href}
        className={classes}
        draggable={false}
        data-testid="gallery-card"
        data-card={row.id}
        data-key={props.itemKey}
        aria-label={title}
        aria-keyshortcuts={props.movable ? moveKeys() : undefined}
        onClick={props.onOpen}
        onKeyDown={props.onKeyDown}
        onPointerDown={props.onPointerDown}
        onContextMenu={props.onContextMenu}
      >
        {props.previewHeight > 0 && (
          <div className={`gallery-card-preview${props.fit ? ' fit' : ''}`} style={{ height: props.previewHeight }} data-testid="gallery-preview" data-kind={props.source?.kind ?? 'none'}>
            <PreviewBody source={props.source} blocks={props.blocks} height={props.previewHeight} />
          </div>
        )}
        <div className="gallery-card-body">
          {props.showTitle && (
            <div className="gallery-card-title" data-testid="gallery-card-title">
              {row.icon && (
                <span className="gallery-card-icon">
                  <PageIcon icon={row.icon} size={16} hidden fallback={<FileText size={16} aria-hidden />} />
                </span>
              )}
              <span className="gallery-card-name">{title}</span>
            </div>
          )}
          {props.properties.map((p) => {
            const view = cellView(p, row, props.ctx);
            if (view.kind === 'empty') return null;
            return (
              <div key={p.id} className="gallery-card-prop" data-testid="gallery-card-prop" data-property={p.id}>
                <CellContent view={view} place="table" links={false} label={p.name} />
              </div>
            );
          })}
        </div>
      </a>
      {props.onMenu && <RowMoreButton title={title} open={!!props.menuOpen} className="gallery-card-more" onOpen={props.onMenu} />}
    </div>
  );
}

/** An image that leaves an empty preview when it cannot be loaded. */
function PreviewImage({ url }: { url: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return <img className="gallery-card-image" src={url} alt="" loading="lazy" decoding="async" draggable={false} referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}

/** The content preview's top padding and line height (gallery.css .gallery-content). */
const CONTENT_PAD = 10;
const CONTENT_LINE = 18;

function PreviewBody({ source, blocks, height }: { source: PreviewSource; blocks: Block[] | undefined; height: number }) {
  if (!source) return null;
  if (source.kind === 'image') return <PreviewImage url={source.url} />;
  if (source.kind === 'fill') return <div className="gallery-card-fill" style={{ background: source.background }} />;
  if (!blocks) return null;
  // A page whose first blocks hold an image shows that image (Notion's "Sayfa içeriği"); else its text.
  for (const b of blocks) {
    if (b.type !== 'image') continue;
    const url = mediaSrc((b.props as { url?: unknown }).url);
    if (url) return <PreviewImage url={url} />;
  }
  return <ContentPreview blocks={blocks} lines={Math.max(1, Math.floor((height - CONTENT_PAD) / CONTENT_LINE))} />;
}

type Inline = { type: string; text?: string; content?: unknown; props?: Record<string, unknown>; styles?: Record<string, unknown> };

/**
 * A page's first blocks, read-only and small: one line per block (cut with an ellipsis), as many
 * as the preview holds; headings, text, lists and quotes; mentions as the editor draws them.
 */
function ContentPreview({ blocks, lines }: { blocks: Block[]; lines: number }) {
  const shown: { key: string; line: { kind: string; body: ReactNode } }[] = [];
  // A numbered list counts its items as the page does; any other block restarts it.
  let number = 0;
  for (const b of flatColumns(blocks)) {
    number = b.type === 'numberedListItem' ? number + 1 : 0;
    const line = previewLine(b, number);
    if (line) shown.push({ key: b.id, line });
  }
  if (shown.length === 0) return null;
  return (
    <div className="gallery-content" data-testid="gallery-content" aria-hidden>
      {shown.slice(0, lines).map(({ key, line }, i) => (
        <div key={key ?? i} className={`gallery-content-line ${line.kind}`}>
          {line.body}
        </div>
      ))}
    </div>
  );
}

/** A column list as its columns' blocks, in order (review M5: a page that starts with columns still has a preview). */
function flatColumns(blocks: readonly Block[]): Block[] {
  return blocks.flatMap((b) => (b.type === 'columnList' ? (b.children ?? []).flatMap((col) => col.children ?? []) : [b]));
}

function previewLine(block: Block, number: number): { kind: string; body: ReactNode } | null {
  const props = block.props as Record<string, unknown>;
  const text = <InlineText content={block.content} />;
  switch (block.type) {
    case 'heading':
      return { kind: `h h${Math.min(3, Math.max(1, Number(props.level) || 1))}`, body: text };
    case 'bulletListItem':
      return { kind: 'li', body: <>• {text}</> };
    case 'numberedListItem':
      return { kind: 'li', body: <>{number}. {text}</> };
    case 'checkListItem':
      return { kind: 'li', body: <>{props.checked ? '☑' : '☐'} {text}</> };
    case 'quote':
      return { kind: 'quote', body: text };
    case 'subpage':
    case 'pageLink':
      return { kind: 'p', body: <PageName id={String(props.pageId ?? '')} /> };
    case 'image':
      return null;
    default:
      return Array.isArray(block.content) && block.content.length > 0 ? { kind: 'p', body: text } : null;
  }
}

function InlineText({ content }: { content: unknown }): ReactNode {
  if (!Array.isArray(content)) return null;
  return (content as Inline[]).map((c, i) => {
    if (c.type === 'text') return <span key={i}>{c.text ?? ''}</span>;
    if (c.type === 'link') return <InlineText key={i} content={c.content} />;
    if (c.type === 'mention') return <Mention key={i} props={c.props ?? {}} />;
    if (c.type === 'inlineEquation') return <span key={i}>{String(c.props?.latex ?? '')}</span>;
    return null;
  });
}

/** A mention as the editor draws it: a page by its title from the tree ("Erişilemeyen sayfa" out of reach), a person by the stored name, a date in the interface language. */
function Mention({ props }: { props: Record<string, unknown> }) {
  const locale = useLocale();
  if (props.kind === 'page') return <PageName id={String(props.id ?? '')} />;
  if (props.kind === 'date') {
    const date = String(props.date ?? '');
    const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    const text = d ? new Intl.DateTimeFormat(locale === 'tr' ? 'tr-TR' : 'en-US', { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]))) : date;
    return <span>@{text}</span>;
  }
  return <span>@{String(props.label ?? '')}</span>;
}

/** A page's title from the tree, or from the titles route for a row; "Erişilemeyen sayfa" when the route omitted it. */
function PageName({ id }: { id: string }) {
  const m = useT();
  const ref = usePageRef(id, '');
  if (ref.kind === 'loading') return <span>…</span>;
  if (ref.kind === 'missing') return <span className="gallery-content-missing">{m.editor.pageUnavailable}</span>;
  return <span>{ref.page.title || m.untitled}</span>;
}
