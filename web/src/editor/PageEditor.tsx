import '@blocknote/mantine/style.css';
import '@fontsource/source-serif-4/400.css';
import '@fontsource/source-serif-4/600.css';
import '@fontsource/source-serif-4/700.css';
import 'katex/dist/katex.min.css';
import './editor.css';
import { SideMenuExtension } from '@blocknote/core/extensions';
import type { CollaborationUser } from '@blocknote/core/yjs';
import { BlockNoteView } from '@blocknote/mantine';
import { EmojiPickerController, FormattingToolbarController, LinkToolbarController, SideMenuController, useCreateBlockNote } from '@blocknote/react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { PageDetail, TreePage } from '../api';
import { useLocale, useT } from '../i18n';
import { currentUser } from '../me';
import { HistoryPanel } from '../history/HistoryPanel';
import { createHistoryStorage } from '../history/storage';
import { applyMeta, clearRoomView, closeHistory, historyAllowed, loadPage, setRoomView, useHistoryOpen, usePageState } from '../page/page-state';
import { refreshTree } from '../shell/tree-store';
import { useResolvedTheme } from '../theme';
import { avatarColor } from '../ui/avatar-model';
import { setEditorHost, type AnyEditor } from './actions';
import { EditorSideMenu } from './BlockMenu';
import { EditorPageContext } from './blocks/page-ref';
import { caretRect, ConversionStatus, EditorPopups, type EditorPopup } from './EditorPopups';
import { MediaPanel } from './MediaPanel';
import { MentionMenus } from './mention-menus';
import { editorOptions } from './options';
import { pageIdOfUrl } from './paste';
import { flashBlock } from './selection';
import { BlockPresence, useRoomPresence } from './Presence';
import { allowReload, markUnsynced } from '../page/unsynced';
import { acquireRoom, openFresh, releaseRoom, setRoomsOwner } from './live-rooms';
import { noteStaleReload, shouldReloadForStale } from './room-epoch';
import type { Room } from './room';
import { FLOATING_LAYER, SlashMenu, SUGGESTION_LAYER } from './SlashMenu';
import { StatusBanner } from './StatusBanner';
import { watchSubpageBlocks } from './subpage-sync';
import { Toolbar } from './Toolbar';
import { panelUploads, uploadFile } from './uploads';
import { toast } from '../ui/toast';

// The page body (spec §6 Sayfa, §9): BlockNote bound to the page's live room. Everyone in the
// room types into one Yjs document; other people's cursors show their name while they are
// active. This module is the lazy chunk: BlockNote, Mantine and the serif font load only when
// a page opens. The room's state goes to page-state.ts, where the page view and the topbar
// read it. Typing waits for the first sync, so an empty local document never competes with
// the room's first block; after that, edits made while reconnecting merge when it is back.
// Task 7 adds the menus: "/" (SlashMenu), "@" and "[[" (mention-menus), the gutter's "+" and
// handle with the block menu (BlockMenu), the selection toolbar (Toolbar) and the floating
// pickers they open (EditorPopups); a `#b-<block id>` address scrolls to that block and flashes it.
// Task 9 adds the media blocks' uploads (uploads.ts) and their file panel (MediaPanel).
// Task 10 adds the version history: BlockNote's Yjs versioning over the room's snapshots
// (history/storage.ts) and its panel (history/HistoryPanel.tsx), opened from the topbar.
// Task 11 adds the presence (Presence.tsx): the other people's avatars in the topbar and at the
// blocks their cursors are in, and this client's edit time in its awareness state.
// The final fix wave adds subpage-sync.ts (F7: deleting a subpage block trashes its page).

const PALETTE = new Set(['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red', 'teal']);

/**
 * Another person's cursor: a caret in their palette colour and their name on it. The colour
 * comes from their presence, so only a palette name is used (anything else is gray); the name
 * and the account id (`data-uid`, which the presence avatars find it by) are the ones the room
 * stamped from their account.
 */
function renderCursor(user: CollaborationUser): HTMLElement {
  const color = typeof user.color === 'string' && PALETTE.has(user.color) ? user.color : 'gray';
  const base = document.createElement('span');
  base.classList.add('bn-collaboration-cursor__base');
  const uid = user.uid;
  if (typeof uid === 'string') base.dataset.uid = uid;
  base.style.setProperty('--cursor-color', `var(--${color}-text)`);
  const caret = document.createElement('span');
  caret.setAttribute('contenteditable', 'false');
  caret.classList.add('bn-collaboration-cursor__caret');
  const label = document.createElement('span');
  label.classList.add('bn-collaboration-cursor__label');
  label.append(document.createTextNode(String(user.name ?? '')));
  caret.append(label);
  base.append(document.createTextNode('⁠'), caret, document.createTextNode('⁠'));
  return base;
}

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** `detail` is the page's GET /api/pages/:id answer (the media and history tasks read it); `editable` comes from page-state.ts. */
export default function PageEditor({ page, editable }: { page: TreePage; detail: PageDetail; editable: boolean }) {
  const [room, setRoom] = useState<Room | null>(null);
  // Bumped when the room goes stale again within a minute of a reload: the page then opens without its copy.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // The page's room from live-rooms.ts: still open if edits made here earlier wait to be delivered.
    setRoomsOwner(currentUser()?.id ?? null);
    const r = acquireRoom(page.id);
    let syncs = 0;
    // A room kept open in the background may be synced already.
    if (r.status.get() !== 'connecting') setRoomView(page.id, { status: r.status.get() });
    const offStatus = r.status.subscribe(() => {
      const status = r.status.get();
      setRoomView(page.id, { status });
      // Back after a lost connection: the level may have changed meanwhile (the room tells a
      // reconnecting client its last cover / lock / options itself, on connect).
      if (status === 'synced' && ++syncs > 1) void loadPage(page.id);
    });
    const offEnded = r.ended.subscribe(() => {
      setRoomView(page.id, { ended: r.ended.get() });
      // The page may be gone from this person's tree: the shell then shows "not found".
      void refreshTree();
    });
    // The device's copy was made before the room was rolled back: it was dropped, and the page says so.
    const offDropped = r.dropped.subscribe(() => setRoomView(page.id, { droppedOffline: r.dropped.get() }));
    if (r.dropped.get()) setRoomView(page.id, { droppedOffline: true });
    // The room refused this document's epoch (4410) or a hello disagreed with it: the copy is gone and
    // its edits with it, so the page starts over. The reload bypasses the leave guard, which would
    // otherwise ask about another page's edits; those stay in their own device copies (P8-R84 F3).
    const reloadIfStale = () => {
      if (!r.stale.get()) return;
      markUnsynced(page.id, { pending: false, atRisk: false });
      if (shouldReloadForStale(Date.now(), page.id)) {
        noteStaleReload(Date.now(), page.id);
        allowReload();
        location.reload();
      } else {
        // Refused again right after a reload (N2): no copy this time, the room connects fresh.
        openFresh(page.id);
        setAttempt((n) => n + 1);
      }
    };
    const offStale = r.stale.subscribe(reloadIfStale);
    reloadIfStale(); // a room that went stale before this editor took it
    const offCustom = r.onCustom((msg) => {
      // The write right changed (level raised or lowered, page trashed or restored): the page is
      // read again, so the body, the "⋯" options and the lock buttons follow the new level.
      if (msg.type === 'readonly' || msg.type === 'writable') {
        setRoomView(page.id, { readonly: msg.type === 'readonly' });
        void loadPage(page.id);
      } else if (msg.type === 'too_large') setRoomView(page.id, { tooLarge: true });
      else if (msg.type === 'fits') setRoomView(page.id, { tooLarge: false });
      else if (msg.type === 'meta') {
        const { type: _type, ...meta } = msg;
        applyMeta(page.id, meta);
      }
    });
    setRoom(r);
    return () => {
      offStatus();
      offEnded();
      offCustom();
      offDropped();
      r.ackDropped();
      offStale();
      releaseRoom(page.id);
      closeHistory(page.id);
      clearRoomView(page.id);
      setRoom(null);
    };
  }, [page.id, attempt]);

  if (!room) return null;
  return <LiveEditor key={page.id} room={room} pageId={page.id} editable={editable} />;
}

function LiveEditor({ room, pageId, editable }: { room: Room; pageId: string; editable: boolean }) {
  const m = useT();
  const locale = useLocale();
  const theme = useResolvedTheme();
  const state = usePageState(pageId);
  const status = useSyncExternalStore(room.status.subscribe, room.status.get, room.status.get);
  const [synced, setSynced] = useState(status === 'synced');
  useEffect(() => {
    if (status === 'synced') setSynced(true);
  }, [status]);

  const me = currentUser();
  const history = useMemo(() => createHistoryStorage(pageId, { live: room.doc }), [pageId, room]);
  // A file dropped or pasted into the page: BlockNote makes its block and drops a failed upload's
  // error, so the hook says it (the server code's text) and takes the empty block away. The file
  // panel reports its own uploads (`panelUploads`).
  const created = useRef<AnyEditor | null>(null);
  const upload = useCallback(
    async (file: File, blockId?: string) => {
      try {
        return await uploadFile(pageId, file);
      } catch (e) {
        if (blockId && !panelUploads.has(blockId)) {
          toast((e as Error).message);
          setTimeout(() => {
            const ed = created.current;
            const block = ed?.getBlock(blockId) as { props: Record<string, unknown> } | undefined;
            if (ed && block && !block.props.url) ed.removeBlocks([blockId]);
          });
        }
        throw e;
      }
    },
    [pageId],
  );
  const editor = useCreateBlockNote(
    editorOptions({
      locale,
      label: m.editor.body,
      reducedMotion: reducedMotion(),
      provider: room.provider,
      fragment: room.fragment,
      user: { name: me?.name ?? '', color: avatarColor(me?.id ?? '') },
      renderCursor,
      uploadFile: upload,
      history,
    }),
    [room, locale],
  );
  created.current = editor as unknown as AnyEditor;
  const historyOpen = useHistoryOpen(pageId) && historyAllowed(state) && synced;

  const [popup, setPopup] = useState<EditorPopup | null>(null);
  const closePopup = useCallback(() => {
    setPopup((p) => {
      if (p?.kind === 'blockMenu') editor.getExtension(SideMenuExtension)?.unfreezeMenu();
      return null;
    });
  }, [editor]);

  // What the menus and shortcuts open: the pickers and menus drawn below.
  useEffect(() => {
    const ed = editor as unknown as AnyEditor;
    const anchorOr = (a: Element | DOMRect | null) => a ?? caretRect(ed);
    setEditorHost(ed, {
      pageId,
      openMove: (blockId, anchor) => setPopup({ kind: 'move', blockId, anchor: anchorOr(anchor) as HTMLElement | DOMRect }),
      openPageLink: (blockId, anchor) => setPopup({ kind: 'pageLink', blockId, anchor: anchorOr(anchor) as HTMLElement | DOMRect }),
      openLinkedView: (blockId, anchor) => setPopup({ kind: 'linkedView', blockId, anchor: anchorOr(anchor) as HTMLElement | DOMRect }),
      openBlockMenu: (blockId, anchor) => setPopup({ kind: 'blockMenu', blockId, anchor: anchorOr(anchor) as HTMLElement | DOMRect }),
      openDatePicker: () => setPopup({ kind: 'date', anchor: caretRect(ed) }),
      openToolbarMenu: (menu) => setPopup(menu),
      openPastedUrl: (pasted) => setPopup({ kind: 'paste', pasted, anchor: caretRect(ed), pageId: pageIdOfUrl(pasted.url, location.origin) }),
    });
    return () => void setEditorHost(ed, null);
  }, [editor, pageId]);

  useBlockAnchor(editor as unknown as AnyEditor, synced);

  // Whether the synced body is empty (only empty paragraphs): an empty database row offers its
  // templates above it (database/templates/EmptyRowTemplates.tsx, Plan 6 Task 8).
  useEffect(() => {
    if (!synced) return;
    const read = () => setRoomView(pageId, { empty: bodyIsEmpty(editor.document as unknown as { type: string; content?: unknown; children: unknown[] }[]) });
    read();
    return editor.onChange(read);
  }, [editor, synced, pageId]);

  // A subpage block is its page (F7): deleting it trashes the page, bringing it back restores it;
  // likewise an inline database's block, and a linked view block's link goes with it (Plan 5 Task 10).
  useEffect(() => watchSubpageBlocks(editor as unknown as AnyEditor), [editor]);

  // The other people on the page (Presence.tsx): the topbar's avatars and the ones beside their blocks.
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const [body, setBody] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const read = () => setBody(editor.domElement ?? null);
    read();
    return editor.onMount(read);
  }, [editor]);
  const marks = useRoomPresence({
    pageId,
    room,
    selfUid: me?.id ?? '',
    body,
    frame,
    flash: (blockId) => {
      const view = editor.prosemirrorView;
      if (view) void flashBlock(view, blockId, !reducedMotion());
    },
  });

  return (
    <div ref={setFrame} className="page-editor" data-testid="page-editor" data-synced={synced ? 'true' : 'false'}>
      <StatusBanner room={state.room} />
      <EditorPageContext.Provider value={pageId}>
        <BlockNoteView
          editor={editor}
          editable={editable && synced && !state.room.ended}
          theme={theme}
          className="ern-editor"
          slashMenu={false}
          sideMenu={false}
          formattingToolbar={false}
          linkToolbar={false}
          emojiPicker={false}
          filePanel={false}
        >
          <SlashMenu />
          <MentionMenus />
          <EmojiPickerController triggerCharacter=":" floatingUIOptions={SUGGESTION_LAYER} />
          <FormattingToolbarController formattingToolbar={Toolbar} floatingUIOptions={FLOATING_LAYER} />
          <LinkToolbarController floatingUIOptions={FLOATING_LAYER} />
          <SideMenuController sideMenu={EditorSideMenu} floatingUIOptions={FLOATING_LAYER} />
        </BlockNoteView>
        <EditorPopups editor={editor as unknown as AnyEditor} pageId={pageId} popup={popup} onClose={closePopup} />
        <ConversionStatus />
        <MediaPanel editor={editor as unknown as AnyEditor} />
        {historyOpen && <HistoryPanel editor={editor as unknown as AnyEditor} onClose={() => closeHistory(pageId)} />}
      </EditorPageContext.Provider>
      <BlockPresence marks={marks} />
    </div>
  );
}

/** A body with no content: every block an empty paragraph without children. */
function bodyIsEmpty(doc: { type: string; content?: unknown; children: unknown[] }[]): boolean {
  return doc.every((b) => b.type === 'paragraph' && (!Array.isArray(b.content) || b.content.length === 0) && b.children.length === 0);
}

/**
 * Opening `…/p/<id>#b-<block id>` (Bloğa bağlantı kopyala) scrolls to that block once the room
 * synced and flashes it; so does a later change of the address's anchor on the same page.
 */
function useBlockAnchor(editor: AnyEditor, synced: boolean) {
  useEffect(() => {
    if (!synced) return;
    const go = () => {
      const m = /^#b-([\w-]+)$/.exec(location.hash);
      const view = editor.prosemirrorView;
      if (m && view) void flashBlock(view, m[1]!, !reducedMotion());
    };
    // The room's content may land a moment after the sync message.
    const t = setTimeout(go, 50);
    window.addEventListener('hashchange', go);
    return () => {
      clearTimeout(t);
      window.removeEventListener('hashchange', go);
    };
  }, [editor, synced]);
}
