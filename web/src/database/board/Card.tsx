import type { PropertyDef } from '@ernation/shared';
import { FileText } from 'lucide-react';
import { type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { useLocale, useT } from '../../i18n';
import { usePageRef } from '../../editor/blocks/page-ref';
import { formatMentionDate } from '../../editor/blocks/logic';
import { PageIcon } from '../../page/PageIcon';
import { isFileUrl } from '../../page/icons';
import { cellView, type CellCtx } from '../cells';
import { CellContent } from '../cells/ReadOnlyCell';
import type { ListRow } from '../db-store';
import { RowMoreButton } from '../RowActions';
import type { PreviewSrc } from './card-preview';

// A board card (Plan 5 Task 6, parity §2.12 "Pano"): its preview (cover, first image of a files
// property, or the start of its body, card-preview.ts), its icon and title, then the view's shown
// properties as read-only chips (Plan 4's cell display: masked values stay `restricted`, a
// relation's hidden pages a count, people named only from the reader's list). The title is the
// card's one control: a click or Enter opens the row as the view says; ⌘/Ctrl+Shift+arrows move
// the card (Board.tsx). Dragging starts anywhere on the card (pointer events, Board.tsx).

export type CardProps = {
  row: ListRow;
  itemKey: string;
  /** The view's shown properties without the title, in its order. */
  properties: PropertyDef[];
  ctx: CellCtx;
  preview: PreviewSrc;
  /** The body's first blocks for a content preview (undefined while unread). */
  blocks: unknown[] | undefined;
  fit: boolean;
  movable: boolean;
  dragging: boolean;
  onOpen(): void;
  onPointerDown(e: PointerEvent<HTMLDivElement>): void;
  onKeyDown(e: KeyboardEvent<HTMLButtonElement>): void;
  /** The card's "⋯" (its row menu, P5-R83 I3); absent when the reader may do nothing there. */
  onMenu?(anchor: HTMLElement): void;
  menuOpen?: boolean;
  onContextMenu?(e: MouseEvent<HTMLDivElement>): void;
};

export function Card(props: CardProps) {
  const m = useT();
  const { row, ctx } = props;
  const title = row.title || m.untitled;
  const chips = props.properties.flatMap((p) => {
    const view = cellView(p, row, ctx);
    return view.kind === 'empty' || (view.kind === 'check' && !view.checked) ? [] : [{ p, view }];
  });
  return (
    <div
      className={`board-card${props.dragging ? ' dragging' : ''}${props.movable ? ' movable' : ''}`}
      data-testid="board-card"
      data-row={row.id}
      data-key={props.itemKey}
      data-edited={row.edited_at}
      onPointerDown={props.onPointerDown}
      onContextMenu={props.onContextMenu}
      onClick={(e) => {
        // A click on the card (not a drag) opens it, like its title.
        if (e.target === e.currentTarget || !(e.target as HTMLElement).closest('button, a')) props.onOpen();
      }}
    >
      <CardPreview src={props.preview} blocks={props.blocks} fit={props.fit} />
      {props.onMenu && <RowMoreButton title={title} open={!!props.menuOpen} className="board-card-more" onOpen={props.onMenu} />}
      <div className="board-card-body">
        <button
          type="button"
          className="board-card-title"
          data-testid="board-card-open"
          title={props.movable ? m.database.boardView.cardHint : undefined}
          onClick={(e) => {
            e.stopPropagation();
            props.onOpen();
          }}
          onKeyDown={props.onKeyDown}
        >
          {row.icon && (
            <span className="board-card-icon">
              <PageIcon icon={row.icon} size={16} hidden />
            </span>
          )}
          <span className="board-card-name">{title}</span>
        </button>
        {chips.length > 0 && (
          <div className="board-card-props">
            {chips.map(({ p, view }) => (
              <div key={p.id} className={`board-card-prop db-td-${p.type}`} data-property={p.id} title={p.name}>
                <CellContent view={view} place="table" links={false} label={p.name} />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function CardPreview({ src, blocks, fit }: { src: PreviewSrc; blocks: unknown[] | undefined; fit: boolean }) {
  if (!src) return null;
  if (src.kind === 'image') {
    return (
      <div className={`board-card-preview image${fit ? ' fit' : ''}`} data-testid="board-card-preview" data-kind="image">
        <img src={src.url} alt="" loading="lazy" draggable={false} referrerPolicy="no-referrer" />
      </div>
    );
  }
  if (src.kind === 'fill') {
    return <div className="board-card-preview fill" data-testid="board-card-preview" data-kind="fill" style={{ background: src.background }} aria-hidden />;
  }
  // A content preview takes its place once read; an empty body (or a page out of reach) shows none.
  if (blocks !== undefined && blocks.length === 0) return null;
  return (
    <div className="board-card-preview content" data-testid="board-card-preview" data-kind="content" aria-hidden>
      {blocks && <PreviewBlocks blocks={blocks} />}
    </div>
  );
}

type InlineItem = { type?: string; text?: string; styles?: Record<string, unknown>; href?: string; content?: InlineItem[]; props?: Record<string, string> };
type BlockItem = { id?: string; type?: string; props?: Record<string, unknown>; content?: unknown; children?: BlockItem[] };

/** Blocks a preview draws as text (with their inline content). */
const TEXT_BLOCKS = new Set(['paragraph', 'heading', 'bulletListItem', 'numberedListItem', 'checkListItem', 'toggleListItem', 'quote', 'codeBlock', 'callout']);

/** The start of a body, read-only and small (as the editor draws it; a mentioned page from the tree, never its stored label). */
function PreviewBlocks({ blocks }: { blocks: unknown[] }) {
  const out: ReactNode[] = [];
  const walk = (list: BlockItem[], depth: number) => {
    for (const b of list) {
      if (out.length >= 12 || !b || typeof b !== 'object') return;
      const key = `${out.length}`;
      if (b.type && TEXT_BLOCKS.has(b.type)) {
        const level = b.type === 'heading' ? Number(b.props?.level ?? 1) : 0;
        const marker = b.type === 'bulletListItem' ? '• ' : b.type === 'checkListItem' ? (b.props?.checked ? '☑ ' : '☐ ') : '';
        out.push(
          <div key={key} className={`board-pv board-pv-${b.type}${level ? ` h${Math.min(3, level)}` : ''}`} style={depth ? { paddingLeft: depth * 8 } : undefined}>
            {marker}
            <Inline items={Array.isArray(b.content) ? (b.content as InlineItem[]) : []} />
          </div>,
        );
      } else if (b.type === 'image' && typeof b.props?.url === 'string' && (b.props.url.startsWith('https://') || isFileUrl(b.props.url))) {
        out.push(<img key={key} className="board-pv-image" src={String(b.props.url)} alt="" loading="lazy" draggable={false} referrerPolicy="no-referrer" />);
      } else if (b.type === 'divider') {
        out.push(<hr key={key} className="board-pv-divider" />);
      } else if (b.type === 'pageLink' || b.type === 'subpage') {
        out.push(
          <div key={key} className="board-pv">
            <PageMention id={String(b.props?.pageId ?? '')} />
          </div>,
        );
      }
      if (Array.isArray(b.children) && b.children.length) walk(b.children, depth + 1);
    }
  };
  walk(blocks as BlockItem[], 0);
  return <>{out}</>;
}

/** Inline content read-only (a card's body preview, a database's description): a mentioned page from the tree, never its stored label. */
export function PreviewInline({ items }: { items: InlineItem[] }) {
  return <Inline items={items} />;
}

function Inline({ items }: { items: InlineItem[] }) {
  return (
    <>
      {items.map((it, i) => {
        if (it.type === 'text') {
          const s = it.styles ?? {};
          const cls = [s.bold && 'b', s.italic && 'i', s.underline && 'u', s.strike && 's', s.code && 'c'].filter(Boolean).join(' ');
          return cls ? (
            <span key={i} className={`board-pv-t ${cls}`}>
              {it.text}
            </span>
          ) : (
            <span key={i}>{it.text}</span>
          );
        }
        if (it.type === 'link') return <Inline key={i} items={it.content ?? []} />;
        if (it.type === 'mention') {
          const p = it.props ?? {};
          if (p.kind === 'page') return <PageMention key={i} id={p.id ?? ''} />;
          if (p.kind === 'date') return <DateText key={i} date={p.date ?? ''} />;
          return <span key={i} className="board-pv-mention">@{p.label}</span>;
        }
        return null;
      })}
    </>
  );
}

function DateText({ date }: { date: string }) {
  const locale = useLocale();
  return <span className="board-pv-mention">@{formatMentionDate(date, locale)}</span>;
}

/** A mentioned page as the editor resolves it: its tree title, or "Erişilemeyen sayfa" (never the stored label). */
function PageMention({ id }: { id: string }) {
  const m = useT();
  const ref = usePageRef(id, '');
  return (
    <span className="board-pv-mention page">
      <FileText size={12} aria-hidden />
      {ref.kind === 'page' ? ref.page.title || m.untitled : ref.kind === 'missing' ? m.editor.pageUnavailable : '…'}
    </span>
  );
}
