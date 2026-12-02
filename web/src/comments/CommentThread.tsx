import { CommentsExtension, type ThreadData } from '@blocknote/core/comments';
import { FloatingComposer, Thread, useComponentsContext, useExtension, usePortalElement, type ThreadProps } from '@blocknote/react';
import { CheckCircle2, Link, MoreHorizontal, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useSyncExternalStore } from 'react';
import { useT } from '../i18n';
import { pagePath } from '../router';
import { toast } from '../ui/toast';
import { useEditorPage } from '../editor/blocks/page-ref';

// One comment thread as the editor shows it (Plan 6 Task 4): BlockNote's `Thread` (its comments,
// their reactions, the per-comment "Düzenle" / "Sil" menu, "Çöz" / "Yeniden aç" and the reply box)
// under a bar of our own: "{name} çözdü" on a resolved thread and the thread menu with
// "Çöz" / "Yeniden aç", "Yorum bağlantısını kopyala" and, for an editor, "Diziyi sil". A text
// reaction's thread (reaction_only) is drawn by ReactionChips, never as a thread. A reader below
// `comment` sees the comments and nothing to write or click.

/** `…/p/<page>?thread=<id>`: the page opens with the thread selected (Plan 6 Task 5 reads it). */
export const threadLink = (pageId: string, threadId: string) => `${location.origin}${pagePath(pageId)}?thread=${threadId}`;

type Users = ReadonlyMap<string, { username: string }>;

/** The comment users BlockNote has loaded (its user store), drawn again when it loads more. */
export function useCommentUsers(): { users: Users; load(ids: string[]): void } {
  const ext = useExtension(CommentsExtension);
  const store = ext.userStore.store;
  const users = useSyncExternalStore(store.subscribe, () => store.state, () => store.state) as Users;
  return { users, load: (ids) => void ext.userStore.loadUsers(ids) };
}

export const isReactionOnly = (t: ThreadData) => (t.metadata as { reaction_only?: boolean } | undefined)?.reaction_only === true;

function ThreadMenu({ thread }: { thread: ThreadData }) {
  const m = useT();
  const Components = useComponentsContext()!;
  const portal = usePortalElement();
  const ext = useExtension(CommentsExtension);
  const pageId = useEditorPage();
  const auth = ext.threadStore.auth;
  const store = ext.threadStore;
  const canResolve = thread.resolved ? auth.canUnresolveThread(thread) : auth.canResolveThread(thread);
  const copy = async () => {
    if (!pageId) return;
    try {
      await navigator.clipboard.writeText(threadLink(pageId, thread.id));
      toast(m.comments.linkCopied);
    } catch {
      toast(m.rowMenu.copyFailed);
    }
  };
  // A refusal is the store's toast; nothing else to do here.
  const run = (fn: () => Promise<void>) => () => void fn().catch(() => undefined);
  return (
    <Components.Generic.Menu.Root position="bottom-end" portalElement={portal}>
      <Components.Generic.Menu.Trigger>
        <Components.Generic.Toolbar.Button className="bn-button ern-thread-menu-button" label={m.comments.threadMenu} mainTooltip={m.comments.threadMenu} variant="compact">
          <MoreHorizontal size={16} aria-hidden />
        </Components.Generic.Toolbar.Button>
      </Components.Generic.Menu.Trigger>
      <Components.Generic.Menu.Dropdown className="bn-menu-dropdown ern-thread-menu">
        {canResolve &&
          (thread.resolved ? (
            <Components.Generic.Menu.Item icon={<RotateCcw size={16} />} onClick={run(() => store.unresolveThread({ threadId: thread.id }))}>
              {m.comments.reopen}
            </Components.Generic.Menu.Item>
          ) : (
            <Components.Generic.Menu.Item icon={<CheckCircle2 size={16} />} onClick={run(() => store.resolveThread({ threadId: thread.id }))}>
              {m.comments.resolve}
            </Components.Generic.Menu.Item>
          ))}
        <Components.Generic.Menu.Item icon={<Link size={16} />} onClick={() => void copy()}>
          {m.comments.copyLink}
        </Components.Generic.Menu.Item>
        {auth.canDeleteThread(thread) && (
          <Components.Generic.Menu.Item icon={<Trash2 size={16} />} onClick={run(() => store.deleteThread({ threadId: thread.id }))}>
            {m.comments.deleteThread}
          </Components.Generic.Menu.Item>
        )}
      </Components.Generic.Menu.Dropdown>
    </Components.Generic.Menu.Root>
  );
}

/** A thread with its bar; `selected` shows the reply box (only to a reader who may comment). */
export function CommentThread(props: ThreadProps) {
  const { thread } = props;
  const m = useT();
  const Components = useComponentsContext()!;
  const ext = useExtension(CommentsExtension);
  const { users, load } = useCommentUsers();
  const canWrite = ext.threadStore.auth.canCreateThread();
  // BlockNote draws a resolved thread only once its resolver's name is loaded (it throws otherwise).
  const resolver = thread.resolved ? thread.resolvedBy : undefined;
  const missing = !!resolver && !users.has(resolver);
  useEffect(() => {
    if (resolver && missing) load([resolver]);
  }, [resolver, missing]); // eslint-disable-line react-hooks/exhaustive-deps
  if (isReactionOnly(thread) || missing) return null;
  return (
    <div className="ern-thread" data-testid="comment-thread" data-thread-id={thread.id} data-resolved={thread.resolved ? 'true' : 'false'}>
      <Components.Generic.Toolbar.Root className="bn-action-toolbar ern-thread-bar" variant="action-toolbar">
        <span className="ern-thread-state">{resolver ? m.comments.resolvedBy(users.get(resolver)?.username ?? m.comments.someone) : ''}</span>
        <ThreadMenu thread={thread} />
      </Components.Generic.Toolbar.Root>
      <Thread {...props} selected={canWrite ? props.selected : false} maxCommentsBeforeCollapse={canWrite ? props.maxCommentsBeforeCollapse : 1000} />
    </div>
  );
}

/** The composer of a new text comment (BlockNote's, under the selected text). */
export function TextComposer(props: Parameters<typeof FloatingComposer>[0]) {
  return (
    <div className="ern-text-composer" data-testid="comment-composer">
      <FloatingComposer {...props} />
    </div>
  );
}

/**
 * Where focus goes after a delete (I6), once the room's map shows it: the thread's reply box (or
 * its menu) when the thread is still there; else a block thread's badge, else its "Yorum" button;
 * else the page's text (where the commented text was).
 */
export function focusAfterDelete(store: { getThreads(): Map<string, ThreadData>; subscribe(cb: () => void): () => void }, focusText: () => void) {
  return (threadId: string, commentId: string | null, meta: { anchor: string; block?: string } | null) => {
    const gone = () => {
      const t = store.getThreads().get(threadId);
      if (!t) return true;
      return commentId !== null && !t.comments.some((c) => c.id === commentId && !c.deletedAt);
    };
    const go = () =>
      requestAnimationFrame(() => {
        const thread = document.querySelector(`[data-testid="comment-thread"][data-thread-id="${threadId}"]`);
        const inThread = thread?.querySelector<HTMLElement>('.bn-thread-composer [contenteditable="true"]') ?? thread?.querySelector<HTMLElement>('.ern-thread-menu-button');
        if (inThread) return inThread.focus();
        const block = meta?.anchor === 'block' ? meta.block : undefined;
        const near = block ? document.querySelector<HTMLElement>(`[data-testid="block-comment-badge"][data-block-id="${block}"], [data-testid="block-comment-add"][data-block-id="${block}"]`) : null;
        if (near) return near.focus();
        focusText();
      });
    if (gone()) return go();
    const off = store.subscribe(() => {
      if (!gone()) return;
      off();
      clearTimeout(stop);
      go();
    });
    const stop = setTimeout(off, 5000);
  };
}
