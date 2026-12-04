import { CommentEditorSubmitExtension, CommentsExtension, type ThreadData } from '@blocknote/core/comments';
import { FloatingComposer, useCreateBlockNote, useDictionary, useExtension } from '@blocknote/react';
import type { ThreadMeta } from '@ernation/shared';
import { useMemo, useRef, type FocusEvent } from 'react';
import { commentSchema } from './comment-schema';
import type { ErnThreadStore } from './thread-store';

// What every place that starts a thread or lists threads outside the text shares (Plan 6 Tasks 4
// and 5): the new-thread composer (a block, the page discussion, a property), the focus rules of a
// listed thread, and where focus goes once a new thread is posted.

/**
 * A new thread's composer (BlockNote's FloatingComposer card on our comment editor): `metadata`
 * says where the thread goes; `onDone` gets the new thread. Escape on an empty composer calls
 * `onCancel` (with text in it, the text stays: nothing is lost). The callbacks are read when used.
 */
export function NewThreadComposer(props: { metadata: ThreadMeta; onDone?: (threadId: string) => void; onCancel?: () => void; testId: string }) {
  const { metadata, testId } = props;
  const dict = useDictionary();
  const ext = useExtension(CommentsExtension);
  const store = ext.threadStore as ErnThreadStore;
  const calls = useRef(props);
  calls.current = props;
  const editor = useCreateBlockNote(
    {
      trailingBlock: false,
      dictionary: { ...dict, placeholders: { ...dict.placeholders, emptyDocument: dict.placeholders.new_comment } },
      schema: commentSchema,
      extensions: [
        CommentEditorSubmitExtension({
          submitOnEnter: ext.submitOnEnter,
          onSubmit: async (ed) => {
            const thread = await store.createThread({ initialComment: { body: ed.document }, metadata });
            ed.removeBlocks(ed.document);
            calls.current.onDone?.(thread.id);
          },
        }),
      ],
    },
    [JSON.stringify(metadata)],
  );
  return (
    <div
      className="ern-new-thread"
      data-testid={testId}
      onKeyDown={(e) => {
        const cancel = calls.current.onCancel;
        if (e.key === 'Escape' && cancel && editor.isEmpty) {
          e.stopPropagation();
          cancel();
        }
      }}
    >
      <FloatingComposer newCommentEditor={editor as never} />
    </div>
  );
}

/**
 * A listed thread selects itself when focus enters it (a click, or Tab: the keyboard way into the
 * threads, also for readers who cannot write) and lets go when focus leaves it for something that
 * is not a thread (BlockNote's ThreadsSidebar does the same). The handlers are the same objects
 * for the same thread on every render (a memoised card stays put).
 */
export function useThreadFocus(onSelect?: (thread: ThreadData) => void) {
  const ext = useExtension(CommentsExtension);
  const select = useRef(onSelect);
  select.current = onSelect;
  const cache = useMemo(() => new Map<string, { tabIndex: number; onFocus: (e: FocusEvent) => void; onBlur: (e: FocusEvent) => void; thread: ThreadData }>(), []);
  return (thread: ThreadData) => {
    const had = cache.get(thread.id);
    if (had) {
      had.thread = thread;
      return { tabIndex: had.tabIndex, onFocus: had.onFocus, onBlur: had.onBlur };
    }
    const entry = {
      thread,
      tabIndex: 0,
      onFocus: (e: FocusEvent) => {
        if ((e.target as Element).closest?.('.bn-action-toolbar')) return;
        if (ext.store.state.selectedThreadId === thread.id) return;
        ext.selectThread(thread.id, false);
        select.current?.(entry.thread);
      },
      onBlur: (e: FocusEvent) => {
        const to = e.relatedTarget as Element | null;
        if (!to || to.closest('.bn-action-toolbar')) return;
        const inside = to.closest('.bn-thread');
        if (inside && inside.contains(e.target as Node)) return;
        if (to.closest('[data-thread-id]')?.getAttribute('data-thread-id') === thread.id) return;
        if (ext.store.state.selectedThreadId === thread.id) ext.selectThread(undefined);
      },
    };
    cache.set(thread.id, entry);
    return { tabIndex: entry.tabIndex, onFocus: entry.onFocus, onBlur: entry.onBlur };
  };
}

/**
 * After a new thread was posted (review round 1, finding 3, as a block thread's popover does): once
 * the room's map shows it, focus goes to its reply box inside `scope()` (else its card), else to
 * `fallback`, so focus never drops to the page's top.
 */
export function focusPostedThread(store: { getThreads(): Map<string, ThreadData>; subscribe(cb: () => void): () => void }, threadId: string, scope: () => Element | null, fallback?: () => HTMLElement | null) {
  const go = () =>
    requestAnimationFrame(() => {
      const thread = scope()?.querySelector(`[data-thread-id="${CSS.escape(threadId)}"]`);
      const box = thread?.querySelector<HTMLElement>('.bn-thread-composer [contenteditable="true"]') ?? thread?.querySelector<HTMLElement>('.bn-thread');
      (box ?? fallback?.())?.focus();
    });
  if (store.getThreads().has(threadId)) return go();
  const off = store.subscribe(() => {
    if (!store.getThreads().has(threadId)) return;
    off();
    clearTimeout(stop);
    go();
  });
  const stop = setTimeout(off, 5000);
}
