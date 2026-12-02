import { CommentEditorSubmitExtension, CommentsExtension, type ThreadData } from '@blocknote/core/comments';
import { FloatingComposer, useCreateBlockNote, useDictionary, useExtension, useExtensionState, useThreads } from '@blocknote/react';
import type { ThreadMeta } from '@ernation/shared';
import { MessageSquarePlus } from 'lucide-react';
import type { FocusEvent } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n';
import { InEditorUi } from './BlockComments';
import { setComposing, useCommentPage } from './comment-state';
import { commentSchema } from './comment-schema';
import { CommentThread } from './CommentThread';
import type { ErnThreadStore } from './thread-store';

// The page's discussion (Plan 6 Task 5, parity "Sayfa tartışmaları"): its open `page` threads under
// the title (on a row page and in the peek: under the properties), and "Yorum ekle…" for readers
// who may comment. A page without one shows nothing there: "Yorum ekle" among the title's hover
// controls (PageView, as Notion's "Add comment") opens the composer in its place. Drawn by the
// page's editor into the place PageView keeps for it (comment-state).
// "Sayfayı özelleştir › Sayfa tartışmaları: Kapalı" hides it for everyone; the comments panel still
// lists those threads. Resolved page threads are in the panel's "Çözülmüş" tab only.

/**
 * A new thread's composer (BlockNote's FloatingComposer card on our comment editor): a page
 * discussion, a property. `metadata` says where the thread goes; `onDone` gets the new thread.
 */
export function NewThreadComposer(props: { metadata: ThreadMeta; onDone?: (threadId: string) => void; onCancel?: () => void; testId: string }) {
  const { metadata, onDone, onCancel, testId } = props;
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
            const thread = await store.createThread({ initialComment: { body: ed.document }, metadata });
            ed.removeBlocks(ed.document);
            onDone?.(thread.id);
          },
        }),
      ],
    },
    [JSON.stringify(metadata)],
  );
  return (
    // Escape on an empty composer puts it away (with text in it, the text stays: nothing is lost).
    <div
      className="ern-new-thread"
      data-testid={testId}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && onCancel && editor.isEmpty) {
          e.stopPropagation();
          onCancel();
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
 * is not a thread (BlockNote's ThreadsSidebar does the same).
 */
export function useThreadFocus(onSelect?: (thread: ThreadData) => void) {
  const ext = useExtension(CommentsExtension);
  return (thread: ThreadData) => ({
    tabIndex: 0,
    onFocus: (e: FocusEvent) => {
      if ((e.target as Element).closest?.('.bn-action-toolbar')) return;
      if (ext.store.state.selectedThreadId === thread.id) return;
      ext.selectThread(thread.id, false);
      onSelect?.(thread);
    },
    onBlur: (e: FocusEvent) => {
      const to = e.relatedTarget as Element | null;
      if (!to || to.closest('.bn-action-toolbar')) return;
      const inside = to.closest('.bn-thread');
      if (inside && inside.contains(e.target as Node)) return;
      if (to.closest('[data-thread-id]')?.getAttribute('data-thread-id') === thread.id) return;
      if (ext.store.state.selectedThreadId === thread.id) ext.selectThread(undefined);
    },
  });
}

const isPageThread = (t: ThreadData) => (t.metadata as { anchor?: string } | undefined)?.anchor === 'page';

export function PageDiscussion({ pageId, slot, hidden }: { pageId: string; slot: HTMLElement; hidden: boolean }) {
  const m = useT();
  const threads = useThreads();
  const ext = useExtension(CommentsExtension);
  const selected = useExtensionState(CommentsExtension, { selector: (s) => s.selectedThreadId });
  const focus = useThreadFocus();
  const writing = useCommentPage(pageId).composing;
  const setWriting = (on: boolean) => setComposing(pageId, on);
  const canWrite = ext.threadStore.auth.canCreateThread();
  const list = [...threads.values()].filter((t) => isPageThread(t) && !t.resolved && !t.deletedAt).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  if (hidden || (list.length === 0 && !(canWrite && writing))) return null;
  return createPortal(
    <section className="page-discussion" aria-label={m.commentsPanel.discussion} data-testid="page-discussion">
      <InEditorUi>
        <div className="page-discussion-threads">
          {list.map((t) => (
            <CommentThread key={t.id} thread={t} selected={selected === t.id} {...focus(t)} />
          ))}
          {canWrite &&
            (writing ? (
              <NewThreadComposer metadata={{ anchor: 'page' }} testId="page-discussion-composer" onDone={() => setWriting(false)} onCancel={() => setWriting(false)} />
            ) : (
              <button type="button" className="page-discussion-add" data-testid="page-discussion-add" onClick={() => setWriting(true)}>
                <MessageSquarePlus size={16} aria-hidden />
                <span>{m.commentsPanel.addComment}</span>
              </button>
            ))}
        </div>
      </InEditorUi>
    </section>,
    slot,
  );
}
