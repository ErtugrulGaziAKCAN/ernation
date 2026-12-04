import { CommentsExtension } from '@blocknote/core/comments';
import { useExtension, useExtensionState, useThreads } from '@blocknote/react';
import { useEffect, useRef } from 'react';
import type { PageDetail } from '../api';
import type { AnyEditor } from '../editor/actions';
import { closeComments, openComments, useCommentsOpen } from '../page/page-state';
import { dropParam, useRoute } from '../router';
import { setCommentable, setComposing, setOpenCount, useCommentPage } from './comment-state';
import { CommentMargin } from './CommentMargin';
import { CommentsPanel, revealAnchor } from './CommentsPanel';
import { PageDiscussion } from './PageDiscussion';
import { openThreads } from './panel-model';
import { PropertyComments } from './PropertyComments';

// Everything of a page's comments that is not on its text (Plan 6 Task 5), drawn by the page's
// editor (it holds the room's threads): the comments panel, the page discussion, the property
// comments of a row, the margin threads or bubbles. It tells the shell the open count (the
// "Yorumlar" buttons) and selects the thread an address names (`?thread=<id>`, with `?peek=<row>`
// for a row in the peek: the Inbox's and "Yorum bağlantısını kopyala"'s links).

/** Where the panel goes: the peek's place for it when this page is the peeked row, else beside the page. */
const panelHost = (pageId: string) =>
  document.querySelector<HTMLElement>(`[data-comments-host="${CSS.escape(pageId)}"]`) ?? document.querySelector<HTMLElement>('[data-testid="main"]');

export function PageComments(props: { pageId: string; editor: AnyEditor; body: HTMLElement | null; frame: HTMLElement | null; detail: PageDetail; synced: boolean }) {
  const { pageId, editor, body, frame, detail, synced } = props;
  const ext = useExtension(CommentsExtension);
  const threads = useThreads();
  const panelOpen = useCommentsOpen(pageId);
  const { discussion } = useCommentPage(pageId);

  const open = openThreads(threads.values()).length;
  const commentable = ext.threadStore.auth.canCreateThread();
  useEffect(() => setOpenCount(pageId, synced ? open : null), [pageId, open, synced]);
  useEffect(() => setCommentable(pageId, synced && commentable), [pageId, synced, commentable]);
  useEffect(
    () => () => {
      setOpenCount(pageId, null);
      setCommentable(pageId, false);
      setComposing(pageId, false);
    },
    [pageId],
  );

  // `?thread=<id>`: once the room has the thread, the panel opens with it selected and the page
  // scrolls to what it is on. Hidden and missing threads look the same: nothing happens.
  const route = useRoute();
  const target = route.name === 'page' && route.thread ? { page: (route.peek ?? route.pageId).toLowerCase(), thread: route.thread } : null;
  const done = useRef<string | null>(null);
  useEffect(() => {
    if (!target || target.page !== pageId || !synced || done.current === target.thread) return;
    const store = ext.threadStore;
    const apply = () => {
      const t = store.getThreads().get(target.thread);
      if (!t || t.deletedAt) return false;
      done.current = target.thread;
      openComments(pageId);
      ext.selectThread(t.id, false);
      requestAnimationFrame(() => revealAnchor(editor, body, pageId, t, ext.store.state.threadPositions));
      return true;
    };
    if (apply()) return;
    const off = store.subscribe(() => {
      if (apply()) off();
    });
    const stop = setTimeout(off, 15_000);
    return () => {
      off();
      clearTimeout(stop);
    };
  }, [target?.page, target?.thread, pageId, synced]); // eslint-disable-line react-hooks/exhaustive-deps

  // Once that thread has been shown and then closes (the panel closes, another thread or none is
  // selected), `?thread=` leaves the address (review round 1, finding 8): a reload does not open it
  // again, and the same link opens it again. With no `?thread=`, the next one applies afresh.
  const selectedId = useExtensionState(CommentsExtension, { selector: (s) => s.selectedThreadId });
  const seen = useRef(false);
  useEffect(() => {
    if (!target) {
      done.current = null;
      seen.current = false;
      return;
    }
    if (target.page !== pageId || done.current !== target.thread) return;
    const showing = panelOpen && selectedId === target.thread;
    if (showing) seen.current = true;
    else if (seen.current) {
      seen.current = false;
      dropParam('thread');
    }
  }, [target?.page, target?.thread, panelOpen, selectedId, pageId]); // eslint-disable-line react-hooks/exhaustive-deps

  const host = panelOpen ? panelHost(pageId) : null;
  return (
    <>
      {host && <CommentsPanel pageId={pageId} editor={editor} body={body} host={host} onClose={() => closeComments(pageId)} />}
      {discussion && <PageDiscussion pageId={pageId} slot={discussion} hidden={detail.comments_top === 'off'} />}
      <PropertyComments pageId={pageId} />
      <CommentMargin pageId={pageId} editor={editor} body={body} frame={frame} mode={detail.comments_inline === 'minimal' ? 'minimal' : 'margin'} panelOpen={panelOpen} />
    </>
  );
}
