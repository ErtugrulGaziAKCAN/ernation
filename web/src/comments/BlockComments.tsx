import { CommentEditorSubmitExtension, CommentsExtension, type ThreadData } from '@blocknote/core/comments';
import { FloatingComposer, RenderInPortalElement, useCreateBlockNote, useDictionary, useExtension, useThreads } from '@blocknote/react';
import { MessageSquare } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useT } from '../i18n';
import { Popover } from '../ui/Popover';
import type { AnyEditor } from '../editor/actions';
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
function NewBlockThread({ blockId, onDone }: { blockId: string; onDone: () => void }) {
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
            await store.createThread({ initialComment: { body: ed.document }, metadata: { anchor: 'block', block: blockId } });
            ed.removeBlocks(ed.document);
            onDone();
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

type Badge = { blockId: string; count: number; top: number; left: number };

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

  const [badges, setBadges] = useState<Badge[]>([]);
  useLayoutTick(
    body,
    () => {
      const origin = layer.current?.getBoundingClientRect();
      if (!origin) return;
      const next: Badge[] = [];
      for (const [blockId, list] of byBlock) {
        const content = blockContentOf(body, blockId);
        if (!content) continue;
        const box = content.getBoundingClientRect();
        next.push({ blockId, count: list.length, top: Math.round(box.top - origin.top), left: Math.round(box.right - origin.left) + 8 });
      }
      setBadges((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    },
    [byBlock],
  );

  // The popover's thread list: closed once the block has no open thread left and nothing is being written.
  const list = open ? (byBlock.get(open.blockId) ?? []) : [];
  useEffect(() => {
    if (open && !open.compose && list.length === 0) onOpen(null);
  }, [open, list.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const badgeRef = useRef(new Map<string, HTMLButtonElement>());
  const anchor = open ? (badgeRef.current.get(open.blockId) ?? blockContentOf(body, open.blockId) ?? editor.domElement ?? document.body) : null;

  return (
    <>
      <div ref={layer} className="ern-comment-overlay" data-testid="block-comments">
        {badges.map((b) => (
          <button
            key={b.blockId}
            ref={(el) => {
              if (el) badgeRef.current.set(b.blockId, el);
              else badgeRef.current.delete(b.blockId);
            }}
            type="button"
            className="ern-block-comment-badge"
            data-testid="block-comment-badge"
            data-block-id={b.blockId}
            aria-label={m.comments.count(b.count)}
            title={m.comments.count(b.count)}
            aria-expanded={open?.blockId === b.blockId}
            style={{ top: b.top, left: b.left }}
            onClick={() => onOpen(open?.blockId === b.blockId ? null : { blockId: b.blockId, compose: false })}
          >
            <MessageSquare size={14} aria-hidden />
            <span>{b.count}</span>
          </button>
        ))}
      </div>
      {open && anchor && (
        <Popover anchor={anchor} onClose={() => onOpen(null)} width={360} label={m.comments.count(list.length)} className="ern-block-comments" placement="bottom-end">
          <InEditorUi>
            <div className="ern-block-threads" data-testid="block-comment-popover">
              {list.map((t, i) => (
                <CommentThread key={t.id} thread={t} selected={!open.compose && i === list.length - 1} />
              ))}
              {canWrite && (open.compose || list.length === 0) && <NewBlockThread blockId={open.blockId} onDone={() => onOpen({ blockId: open.blockId, compose: false })} />}
            </div>
          </InEditorUi>
        </Popover>
      )}
    </>
  );
}
