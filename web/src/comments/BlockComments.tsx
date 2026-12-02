import { CommentEditorSubmitExtension, CommentsExtension, type ThreadData } from '@blocknote/core/comments';
import { FloatingComposer, RenderInPortalElement, useCreateBlockNote, useDictionary, useExtension, useThreads } from '@blocknote/react';
import { MessageSquare, MessageSquarePlus } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useT, type Messages } from '../i18n';
import { Popover } from '../ui/Popover';
import { editorHost, type AnyEditor } from '../editor/actions';
import { commentAnchorFor } from './anchors';
import { commentSchema } from './comment-schema';
import { CommentThread } from './CommentThread';
import type { ErnThreadStore } from './thread-store';

// Comments on a whole block (Plan 6 Task 4): an image, a file, a sub-page, a database, … (F42:
// comments/anchors.ts). Each block with open block threads gets a speech-bubble badge with their
// count at its right edge; a click opens a popover with those threads (BlockNote's `Thread`, the
// last one with its reply box). "Yorum" on such a block (block menu, media toolbar) opens it with
// a composer for a new thread. Resolved and deleted threads draw nothing here (Task 5's panel
// lists them).

export type BlockCommentsOpen = { blockId: string; compose: boolean };

/** An open (not resolved, not deleted) thread on a whole block. */
const blockOf = (t: ThreadData): string | null => {
  const meta = t.metadata as { anchor?: string; block?: string } | undefined;
  return meta?.anchor === 'block' && typeof meta.block === 'string' && !t.resolved && !t.deletedAt ? meta.block : null;
};

/** The block's own content element (its children's come after it). */
export const blockContentOf = (body: HTMLElement | null, blockId: string): HTMLElement | null =>
  body?.querySelector<HTMLElement>(`.bn-block[data-id="${CSS.escape(blockId)}"] .bn-block-content`) ?? null;

/**
 * Calls `place` again whenever the page's layout may have moved (its content, its size): at most
 * once an animation frame. The overlay positions come from it.
 */
export function useLayoutTick(body: HTMLElement | null, place: () => void, deps: unknown[]) {
  const latest = useRef(place);
  latest.current = place;
  useLayoutEffect(() => {
    if (!body) return;
    let frame = 0;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => ((frame = 0), latest.current()));
    };
    latest.current();
    const mutations = new MutationObserver(schedule);
    mutations.observe(body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'src'] });
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    sizes?.observe(body);
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      mutations.disconnect();
      sizes?.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [body, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** BlockNote's comment UI inside our popover: in a themed root registered with the editor, so its menus and pickers stay styled and count as inside. */
export function InEditorUi({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  return (
    <div ref={setHost} className="ern-comment-ui">
      {host && <RenderInPortalElement target={host}>{children}</RenderInPortalElement>}
    </div>
  );
}

/** The composer of a new thread on block `blockId` (BlockNote's FloatingComposer card, our editor). */
function NewBlockThread({ blockId, onDone }: { blockId: string; onDone: (threadId: string) => void }) {
  const dict = useDictionary();
  const ext = useExtension(CommentsExtension);
  const store = ext.threadStore as ErnThreadStore;
  const editor = useCreateBlockNote(
    {
      trailingBlock: false,
      dictionary: { ...dict, placeholders: { ...dict.placeholders, emptyDocument: dict.placeholders.new_comment } },
      schema: commentSchema,
      extensions: [
        CommentEditorSubmitExtension({
          submitOnEnter: ext.submitOnEnter,
          onSubmit: async (ed) => {
            const thread = await store.createThread({ initialComment: { body: ed.document }, metadata: { anchor: 'block', block: blockId } });
            ed.removeBlocks(ed.document);
            onDone(thread.id);
          },
        }),
      ],
    },
    [blockId],
  );
  return (
    <div className="ern-block-composer" data-testid="block-comment-composer">
      <FloatingComposer newCommentEditor={editor as never} />
    </div>
  );
}

/**
 * What sits at one block's right edge: its badge (open block threads) and, for a reader who may
 * comment but not edit, its "Yorum" button, side by side in one row, so a wide count never covers
 * the button (N4).
 */
type Row = { blockId: string; label: string; top: number; left: number; count: number; add: null | { anchored: boolean } };

/** The slash menu's name of a block type (the badge's and the "Yorum" button's block label). */
const SLASH_KEY: Record<string, string> = {
  paragraph: 'paragraph', heading: 'heading1', bulletListItem: 'bullet', numberedListItem: 'numbered', checkListItem: 'todo', toggleListItem: 'toggle',
  codeBlock: 'code', subpage: 'page', database: 'databaseInline',
};
export function blockLabel(m: Messages, type: string): string {
  const items = m.editor.slash.items as Record<string, { title: string } | undefined>;
  return items[SLASH_KEY[type] ?? type]?.title ?? type;
}

export function BlockComments(props: { editor: AnyEditor; body: HTMLElement | null; open: BlockCommentsOpen | null; onOpen: (open: BlockCommentsOpen | null) => void }) {
  const { editor, body, open, onOpen } = props;
  const m = useT();
  const threads = useThreads();
  const ext = useExtension(CommentsExtension);
  const canWrite = ext.threadStore.auth.canCreateThread();
  const layer = useRef<HTMLDivElement>(null);
  const byBlock = useMemo(() => {
    const out = new Map<string, ThreadData[]>();
    for (const t of threads.values()) {
      const block = blockOf(t);
      if (block) out.set(block, [...(out.get(block) ?? []), t]);
    }
    for (const list of out.values()) list.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return out;
  }, [threads]);

  // A reader who may comment but not edit has no block menu (BlockNote draws no handle on a page
  // it cannot edit): every block gets a "Yorum" button at its right edge, shown on hover; a block
  // that takes block comments (media, sub-page, database, …) keeps it as a tab stop, in document
  // order, since such a block takes no focus itself (I1).
  const readerComments = canWrite && !editor.isEditable;
  const [hovered, setHovered] = useState<string | null>(null);
  useEffect(() => {
    if (!readerComments || !body) return;
    const frame = body.closest('.bn-container') ?? body;
    const move = (e: Event) => {
      const target = e.target as Element | null;
      if (!target || layer.current?.contains(target)) return;
      // Between blocks and in the margin (on the way to the button) the last block stays hovered.
      const block = target.closest?.('.bn-block[data-id]');
      if (block && body.contains(block)) setHovered(block.getAttribute('data-id'));
    };
    const leave = () => setHovered(null);
    frame.addEventListener('pointermove', move);
    frame.addEventListener('pointerleave', leave);
    return () => {
      frame.removeEventListener('pointermove', move);
      frame.removeEventListener('pointerleave', leave);
    };
  }, [readerComments, body]);

  const specs = editor.schema.blockSchema as unknown as Record<string, { content: string }>;
  const [rows, setRows] = useState<Row[]>([]);
  useLayoutTick(
    body,
    () => {
      const origin = layer.current?.getBoundingClientRect();
      if (!origin || !body) return;
      const place = (content: Element) => {
        const box = content.getBoundingClientRect();
        return { top: Math.round(box.top - origin.top), left: Math.round(box.right - origin.left) + 8 };
      };
      const byId = new Map<string, Row>();
      for (const [blockId, list] of byBlock) {
        const content = blockContentOf(body, blockId);
        if (!content) continue;
        byId.set(blockId, { blockId, label: blockLabel(m, content.getAttribute('data-content-type') ?? ''), count: list.length, add: null, ...place(content) });
      }
      if (readerComments) {
        for (const block of body.querySelectorAll<HTMLElement>('.bn-block[data-id]')) {
          const id = block.getAttribute('data-id')!;
          const content = block.querySelector(':scope > .bn-block-content, :scope > .react-renderer > .bn-block-content') ?? block.querySelector('.bn-block-content');
          const type = content?.getAttribute('data-content-type') ?? '';
          if (!content || type === 'column' || type === 'columnList') continue;
          const anchored = commentAnchorFor(type, specs) === 'block' || type === 'table';
          if (!anchored && id !== hovered) continue;
          const row = byId.get(id) ?? { blockId: id, label: blockLabel(m, type), count: 0, add: null, ...place(content) };
          row.add = { anchored };
          byId.set(id, row);
        }
      }
      // Document order (top to bottom): the tab order of the "Yorum" buttons.
      const next = [...byId.values()].sort((a, b) => a.top - b.top || a.left - b.left);
      setRows((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    },
    [byBlock, readerComments, hovered, m],
  );

  // A new thread written in the popover: it stays in "writing" until the room's map shows it, then
  // its reply box takes the focus (I6), so focus never falls out of the popover.
  const [posted, setPosted] = useState<string | null>(null);
  // Closed, or another block's: a post still waiting for the room is no longer this popover's (N4).
  const openBlock = open?.blockId ?? null;
  useEffect(() => setPosted(null), [openBlock]);
  const list = open ? (byBlock.get(open.blockId) ?? []) : [];
  useEffect(() => {
    if (!open) return;
    if (posted && list.some((t) => t.id === posted)) {
      setPosted(null);
      onOpen({ blockId: open.blockId, compose: false });
      requestAnimationFrame(() => {
        const box = document.querySelector<HTMLElement>(`[data-testid="block-comment-popover"] [data-thread-id="${posted}"] .bn-thread-composer [contenteditable="true"]`);
        (box ?? badgeRef.current.get(open.blockId))?.focus();
      });
      return;
    }
    // Closed once the block has no open thread left and nothing is being written.
    if (!open.compose && !posted && list.length === 0) onOpen(null);
  }, [open, list, posted]); // eslint-disable-line react-hooks/exhaustive-deps

  const badgeRef = useRef(new Map<string, HTMLButtonElement>());
  const addRef = useRef(new Map<string, HTMLButtonElement>());
  const anchor = open ? (badgeRef.current.get(open.blockId) ?? addRef.current.get(open.blockId) ?? blockContentOf(body, open.blockId) ?? editor.domElement ?? document.body) : null;
  const host = editorHost(editor);

  return (
    <>
      <div ref={layer} className="ern-comment-overlay" data-testid="block-comments">
        {rows.map((r) => (
          <div key={r.blockId} className="ern-block-comment-row" style={{ top: r.top, left: r.left }}>
            {r.count > 0 && (
              <button
                ref={(el) => {
                  if (el) badgeRef.current.set(r.blockId, el);
                  else badgeRef.current.delete(r.blockId);
                }}
                type="button"
                className="ern-block-comment-badge"
                data-testid="block-comment-badge"
                data-block-id={r.blockId}
                aria-label={m.comments.countOn(r.count, r.label)}
                title={m.comments.countOn(r.count, r.label)}
                aria-expanded={open?.blockId === r.blockId}
                onClick={() => onOpen(open?.blockId === r.blockId ? null : { blockId: r.blockId, compose: false })}
              >
                <MessageSquare size={14} aria-hidden />
                <span>{r.count}</span>
              </button>
            )}
            {r.add && (
              <button
                ref={(el) => {
                  if (el) addRef.current.set(r.blockId, el);
                  else addRef.current.delete(r.blockId);
                }}
                type="button"
                className="ern-block-comment-add"
                data-testid="block-comment-add"
                data-block-id={r.blockId}
                data-shown={r.blockId === hovered || open?.blockId === r.blockId ? 'true' : 'false'}
                tabIndex={r.add.anchored ? 0 : -1}
                aria-label={m.comments.commentOn(r.label)}
                title={m.comments.commentOn(r.label)}
                onClick={() => host?.comments?.onBlock(r.blockId)}
              >
                <MessageSquarePlus size={14} aria-hidden />
                <span>{m.comments.comment}</span>
              </button>
            )}
          </div>
        ))}
      </div>
      {open && anchor && (
        <Popover
          anchor={anchor}
          onClose={() => onOpen(null)}
          width={360}
          label={list.length > 0 ? m.comments.count(list.length) : m.comments.comment}
          className="ern-block-comments"
          placement="bottom-end"
        >
          <InEditorUi>
            <div className="ern-block-threads" data-testid="block-comment-popover">
              {list.map((t, i) => (
                <CommentThread key={t.id} thread={t} selected={!open.compose && i === list.length - 1} />
              ))}
              {canWrite && (open.compose || list.length === 0) && !posted && <NewBlockThread blockId={open.blockId} onDone={(id) => setPosted(id)} />}
            </div>
          </InEditorUi>
        </Popover>
      )}
    </>
  );
}
