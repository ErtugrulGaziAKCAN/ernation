import { createReactBlockSpec } from '@blocknote/react';
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../../api';
import type { SourceSeen } from '../../database/DatabaseView';
import { errorText, useT } from '../../i18n';
import { usePageState } from '../../page/page-state';
import { toast } from '../../ui/toast';
import { editorHost, type AnyEditor } from '../actions';
import { noteInlineHost } from '../subpage-sync';
import { noteBlockSource } from '../database-blocks';

// A database inside a page's body (Plan 5 Task 10, Notion "inline database" and "linked view of
// database"). Props `databaseId` and `linkId`:
// - no `linkId`: the database's own block, its ref block (F13): like a subpage block it is the
//   database (deleting it trashes the database, subpage-sync.ts; moves, restores and duplicates
//   keep it in step on the server). In a page that is not the database's parent (a pasted copy)
//   it shows "Bu veritabanı başka bir sayfada." and, for someone who may edit the page,
//   "Bağlantılı görünüme çevir", and never touches the database's own views.
// - with `linkId`: a linked view, the database through that block's own view set (F15). A block
//   whose link belongs to another page or block (pasted, duplicated) gets its own copy the first
//   time someone with `edit` on this page opens it (POST /api/linked-views with `copy_from`,
//   idempotent on page and block, then one `linkId` write); anyone else sees the source link's
//   views read-only and writes nothing.
// The view is drawn only once the block comes near the screen; pointer events and the keys it takes
// stop at the block (the editor never takes them); the app's shortcut chords go on (`stopKey`).

const DatabaseView = lazy(() => import('../../database/DatabaseView').then((m) => ({ default: m.DatabaseView })));

type BlockLike = { id: string; props: { databaseId: string; linkId: string } };

/**
 * Stops an event at the block for the page's React handlers. ProseMirror itself never takes an
 * event from inside a block without content (BlockNote's node view `stopEvent`), and a native
 * listener here would keep React (listening at the app's root) from the table's own handlers.
 */
const stop = (e: { stopPropagation(): void }) => e.stopPropagation();

/**
 * Keys stop at the block too, but only those the block takes: one its own handlers handled (they run
 * first, React bubbling from the target, and prevent the default) and plain keys (typing, arrows,
 * Enter, Escape, Tab). A ⌘/Ctrl or Alt chord the block left alone goes on, so the app's shortcuts on
 * window and document still work from inside it: ⌘T, ⌘\, ⌘[, the peek's ⌘⇧J/K (React's
 * stopPropagation also stops the native event at the app's root; review M3).
 */
const stopKey = (e: { defaultPrevented: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean; stopPropagation(): void }) => {
  if (e.defaultPrevented || !(e.metaKey || e.ctrlKey || e.altKey)) e.stopPropagation();
};

/** True once `el` has come within `margin` of the screen (it stays true). */
function useNear(el: React.RefObject<HTMLElement | null>, margin = '400px'): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const node = el.current;
    if (!node || near) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setNear(true);
    }, { rootMargin: margin });
    io.observe(node);
    return () => io.disconnect();
  }, [el, margin, near]);
  return near;
}

/** The view a reader last picked in a database block (per block, this browser; review M9). */
const viewKey = (blockId: string) => `ern:block-view:${blockId}`;
function savedView(blockId: string): string | null {
  try {
    return localStorage.getItem(viewKey(blockId));
  } catch {
    return null;
  }
}
function saveView(blockId: string, viewId: string) {
  try {
    localStorage.setItem(viewKey(blockId), viewId);
  } catch {
    // Storage blocked: the block opens on its first view next time.
  }
}

/** Sets this block's `linkId` (one editor transaction), when the block is still there. */
function setLink(editor: AnyEditor, blockId: string, linkId: string) {
  if (editor.getBlock(blockId)) editor.updateBlock(blockId, { props: { linkId } } as never);
}

function DatabaseBlock({ block, editor }: { block: BlockLike; editor: AnyEditor }) {
  const m = useT();
  const t = m.database.inline;
  const ref = useRef<HTMLDivElement>(null);
  const near = useNear(ref);
  const host = editorHost(editor)?.pageId ?? '';
  const level = usePageState(host || null).detail?.level;
  // Linked views of this page change with `edit` on it (F25); typing alone (edit_content) does not.
  const canEdit = editor.isEditable && (level === 'edit' || level === 'full');
  const { databaseId, linkId } = block.props;
  const [source, setSource] = useState<{ seen: SourceSeen | null; failure: unknown } | null>(null);
  const [busy, setBusy] = useState(false);
  const [fallback, setFallback] = useState(false);
  // Moves when a soft-deleted link of this block came back under the same id: the view reads it again.
  const [epoch, setEpoch] = useState(0);
  const tried = useRef<string | null>(null);

  // A new source (the block now shows another database or link): read afresh.
  useEffect(() => {
    setSource(null);
    setFallback(false);
  }, [databaseId, linkId, epoch]);

  const seen = source?.seen ?? null;
  const missing = !!linkId && source?.failure instanceof ApiError && source.failure.status === 404;
  // A linked block showing a link of another page or block (pasted, duplicated), or a link that is gone.
  const foreign = !!linkId && !!seen?.link && (seen.link.host !== host || seen.link.block !== block.id);
  const rewrite = (foreign || missing) && canEdit;

  useEffect(() => {
    // An off-tree inline database is this page's child only as its read says (review M1).
    if (!linkId && seen && host) noteInlineHost(databaseId, seen.info.in_page ? host : null);
    // What the block menu may offer (review M7): only what this read showed.
    noteBlockSource(
      block.id,
      seen
        ? { database: databaseId, inPage: !!seen.info.in_page, level: seen.info.level, ownLink: linkId ? !!seen.link && seen.link.host === host && seen.link.block === block.id : null }
        : null,
    );
  }, [linkId, seen, databaseId, host, block.id]);
  useEffect(() => () => noteBlockSource(block.id, null), [block.id]);

  // The copy is made once per (block, source link); concurrent openers get the same row back.
  useEffect(() => {
    if (!rewrite || tried.current === `${block.id}:${linkId}`) return;
    tried.current = `${block.id}:${linkId}`;
    setBusy(true);
    api.linkedViews
      .create({ host, block: block.id, database: databaseId, copy_from: linkId })
      .then((link) => {
        // This block's own row came back (undo, a cut pasted here; P5-R77): read it again.
        if (link.id === linkId) {
          tried.current = null;
          setEpoch((n) => n + 1);
        } else setLink(editor, block.id, link.id);
      })
      .catch((e: unknown) => {
        // The database is hidden from this person: the block says so (no access), nothing else.
        if (!(e instanceof ApiError && e.status === 404)) toast(errorText(e));
        else setFallback(true);
      })
      .finally(() => setBusy(false));
  }, [rewrite, host, block.id, databaseId, linkId, editor]);
  // A link gone for someone who may not make another: the database's own first view, read-only.
  useEffect(() => {
    if (missing && !canEdit) setFallback(true);
  }, [missing, canEdit]);

  const toLinked = async () => {
    setBusy(true);
    try {
      const link = await api.linkedViews.create({ host, block: block.id, database: databaseId });
      setLink(editor, block.id, link.id);
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  let override: ReactNode = null;
  if (busy) override = <p className="db-embed-note" aria-busy="true">{t.loading}</p>;
  else if (!linkId && seen && !seen.info.in_page) {
    // A ref block outside the database's parent (pasted here): a prompt, never the source's views.
    override = (
      <div className="db-embed-elsewhere" data-testid="db-elsewhere">
        <p className="db-embed-note">{t.elsewhere}</p>
        {canEdit && (
          <button type="button" className="secondary-button small" onClick={() => void toLinked()} data-testid="db-to-linked">
            {t.toLinked}
          </button>
        )}
      </div>
    );
  }

  let body: ReactNode;
  if (!databaseId) body = <p className="db-embed-note" data-testid="db-no-access">{t.noAccess}</p>;
  else if (!near) body = <div className="db-embed-placeholder" aria-busy="true" />;
  else if (fallback && !foreign)
    body = <DatabaseView key={`${databaseId}:own`} db={databaseId} embedded readOnlyViews block={{ host, block: block.id, canEdit: false }} />;
  else {
    body = (
      <DatabaseView
        key={`${databaseId}:${linkId}:${epoch}`}
        db={databaseId}
        link={linkId || undefined}
        embedded
        initialView={savedView(block.id)}
        onView={(id) => saveView(block.id, id)}
        // Someone who may not copy a foreign link sees it read-only (F15).
        block={{ host, block: block.id, canEdit: canEdit && !foreign }}
        onSource={(s, failure) => setSource({ seen: s, failure })}
        override={override}
      />
    );
  }
  return (
    <div
      ref={ref}
      className="ern-db-block"
      contentEditable={false}
      data-testid="database-block"
      data-link={linkId ? 'linked' : 'inline'}
      onKeyDown={stopKey}
      onKeyUp={stopKey}
      onPointerDown={stop}
      onMouseDown={stop}
      onPaste={stop}
      onCopy={stop}
      onCut={stop}
      onDragOver={stop}
      onDrop={stop}
    >
      <Suspense fallback={<div className="db-embed-placeholder" aria-busy="true" />}>{body}</Suspense>
    </div>
  );
}

export const database = createReactBlockSpec(
  { type: 'database', propSchema: { databaseId: { default: '' }, linkId: { default: '' } }, content: 'none' },
  { render: ({ block, editor }) => <DatabaseBlock block={block as unknown as BlockLike} editor={editor as unknown as AnyEditor} /> },
)();
