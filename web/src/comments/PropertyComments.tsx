import { CommentsExtension, type ThreadData } from '@blocknote/core/comments';
import { useExtension, useThreads } from '@blocknote/react';
import { MessageSquare, MessageSquarePlus } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n';
import { Popover } from '../ui/Popover';
import { InEditorUi } from './BlockComments';
import { useCommentPage } from './comment-state';
import { CommentThread } from './CommentThread';
import { focusPostedThread, NewThreadComposer } from './NewThread';

// Comments on a row's properties (Plan 6 Task 5, parity "alan yorumları"): on a row page and in the
// peek, each property that takes comments (not the title, nothing computed) and holds a value shows
// a comment icon on hover; one with open threads shows their count. A click opens a popover with
// those threads (the last one with its reply box) and "Yorum ekle…" for another thread, or, with
// none, the composer of a new thread (`{ anchor: 'property', property }`). Drawn by the row's editor into the places RowProperties
// keeps for them (comment-state), so the properties never load BlockNote.

/** A property's open (not resolved, not deleted) threads, oldest first. */
function byProperty(threads: Map<string, ThreadData>): Map<string, ThreadData[]> {
  const out = new Map<string, ThreadData[]>();
  for (const t of threads.values()) {
    const meta = t.metadata as { anchor?: string; property?: string } | undefined;
    if (meta?.anchor !== 'property' || !meta.property || t.resolved || t.deletedAt) continue;
    out.set(meta.property, [...(out.get(meta.property) ?? []), t]);
  }
  for (const list of out.values()) list.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return out;
}

export function PropertyComments({ pageId }: { pageId: string }) {
  const m = useT();
  const { properties, schema } = useCommentPage(pageId);
  const threads = useThreads();
  const ext = useExtension(CommentsExtension);
  // The right to comment once the room has synced (comment-state, as the title's "Yorum ekle").
  const canWrite = useCommentPage(pageId).commentable;
  const open = useMemo(() => byProperty(threads), [threads]);
  const [shown, setShown] = useState<{ property: string; anchor: HTMLElement } | null>(null);
  // A new thread on a property that has some: "Yorum ekle" under them opens the composer.
  const [compose, setCompose] = useState(false);
  const popover = useRef<HTMLDivElement>(null);
  const show = (next: { property: string; anchor: HTMLElement } | null) => {
    setCompose(false);
    setShown(next);
  };
  const nameOf = (id: string) => schema?.find((p) => p.id === id)?.name ?? '';

  const list = shown ? (open.get(shown.property) ?? []) : [];
  const shownSlot = shown ? properties.get(shown.property) : undefined;
  return (
    <>
      {[...properties].map(([property, slot]) => {
        const count = open.get(property)?.length ?? 0;
        // A property with no value takes no new thread (the room's rule); its existing threads still show.
        if (count === 0 && (!slot.hasValue || !canWrite)) return null;
        const label = count > 0 ? m.commentsPanel.propertyCount(count) : m.commentsPanel.add;
        return createPortal(
          <button
            type="button"
            className="prop-comment-button"
            data-testid="property-comment-button"
            data-property={property}
            data-count={count}
            aria-label={m.commentsPanel.onProperty(label, nameOf(property))}
            title={label}
            aria-expanded={shown?.property === property}
            // The press keeps the focus where it is. Safari never focuses a tapped button, so the focus would leave the
            // row, its :focus-within would hide this button (no comments yet) before the click, and the tap would land on
            // whatever is under it (database.css: a property's comment button).
            onPointerDown={(e) => e.preventDefault()}
            onClick={(e) => show(shown?.property === property ? null : { property, anchor: e.currentTarget })}
          >
            {count > 0 ? <MessageSquare size={14} aria-hidden /> : <MessageSquarePlus size={14} aria-hidden />}
            {count > 0 && <span>{count}</span>}
          </button>,
          slot.el,
          property,
        );
      })}
      {shown && (
        <Popover
          anchor={shown.anchor}
          onClose={() => show(null)}
          width={360}
          label={m.commentsPanel.onProperty(list.length > 0 ? m.commentsPanel.propertyCount(list.length) : m.commentsPanel.add, nameOf(shown.property))}
          className="ern-block-comments"
          placement="bottom-end"
        >
          <InEditorUi>
            <div ref={popover} className="ern-block-threads" data-testid="property-comment-popover">
              {list.map((t, i) => (
                <CommentThread key={t.id} thread={t} selected={!compose && i === list.length - 1} />
              ))}
              {canWrite && shownSlot?.hasValue && (list.length === 0 || compose) && (
                <NewThreadComposer
                  metadata={{ anchor: 'property', property: shown.property }}
                  testId="property-comment-composer"
                  // Posted: the new thread (now the last, with its reply box) takes the focus.
                  onDone={(id) => (setCompose(false), focusPostedThread(ext.threadStore, id, () => popover.current))}
                  onCancel={() => (list.length > 0 ? setCompose(false) : show(null))}
                />
              )}
              {canWrite && shownSlot?.hasValue && list.length > 0 && !compose && (
                <button type="button" className="page-discussion-add" data-testid="property-comment-new" onClick={() => setCompose(true)}>
                  <MessageSquarePlus size={16} aria-hidden />
                  <span>{m.commentsPanel.addComment}</span>
                </button>
              )}
            </div>
          </InEditorUi>
        </Popover>
      )}
    </>
  );
}
