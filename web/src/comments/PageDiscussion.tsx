import { CommentsExtension, type ThreadData } from '@blocknote/core/comments';
import { useExtension, useExtensionState, useThreads } from '@blocknote/react';
import { MessageSquarePlus } from 'lucide-react';
import { useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n';
import { InEditorUi } from './BlockComments';
import { setComposing, useCommentPage } from './comment-state';
import { CommentThread } from './CommentThread';
import { focusPostedThread, NewThreadComposer, useThreadFocus } from './NewThread';

// The page's discussion (Plan 6 Task 5, parity "Sayfa tartışmaları"): its open `page` threads under
// the title (on a row page and in the peek: under the properties), and "Yorum ekle…" for readers
// who may comment. A page without one shows nothing there: "Yorum ekle" among the title's hover
// controls (PageView, as Notion's "Add comment") opens the composer in its place. Drawn by the
// page's editor into the place PageView keeps for it (comment-state).
// "Sayfayı özelleştir › Sayfa tartışmaları: Kapalı" hides it for everyone; the comments panel still
// lists those threads. Resolved page threads are in the panel's "Çözülmüş" tab only.

const isPageThread = (t: ThreadData) => (t.metadata as { anchor?: string } | undefined)?.anchor === 'page';

export function PageDiscussion({ pageId, slot, hidden }: { pageId: string; slot: HTMLElement; hidden: boolean }) {
  const m = useT();
  const threads = useThreads();
  const ext = useExtension(CommentsExtension);
  const selected = useExtensionState(CommentsExtension, { selector: (s) => s.selectedThreadId });
  const focus = useThreadFocus();
  const section = useRef<HTMLElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  // `commentable`: the right to comment once the room has synced (as the title's "Yorum ekle").
  const { composing: writing, commentable: canWrite } = useCommentPage(pageId);
  const setWriting = (on: boolean) => setComposing(pageId, on);
  const list = useMemo(
    () => [...threads.values()].filter((t) => isPageThread(t) && !t.resolved && !t.deletedAt).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
    [threads],
  );
  if (hidden || (list.length === 0 && !(canWrite && writing))) return null;
  // Posted: the new thread is selected (its reply box shows) and takes the focus, as a block thread's popover does.
  const posted = (id: string) => {
    setWriting(false);
    ext.selectThread(id, false);
    focusPostedThread(ext.threadStore, id, () => section.current, () => addButton.current);
  };
  return createPortal(
    <section ref={section} className="page-discussion" aria-label={m.commentsPanel.discussion} data-testid="page-discussion">
      <InEditorUi>
        <div className="page-discussion-threads">
          {list.map((t) => (
            <CommentThread key={t.id} thread={t} selected={selected === t.id} {...focus(t)} />
          ))}
          {canWrite &&
            (writing ? (
              <NewThreadComposer metadata={{ anchor: 'page' }} testId="page-discussion-composer" onDone={posted} onCancel={() => setWriting(false)} />
            ) : (
              <button ref={addButton} type="button" className="page-discussion-add" data-testid="page-discussion-add" onClick={() => setWriting(true)}>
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
