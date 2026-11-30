import '@blocknote/mantine/style.css';
import '@fontsource/source-serif-4/400.css';
import '@fontsource/source-serif-4/600.css';
import '@fontsource/source-serif-4/700.css';
import 'katex/dist/katex.min.css';
import './editor.css';
import { combineByGroup, filterSuggestionItems } from '@blocknote/core';
import type { CollaborationUser } from '@blocknote/core/yjs';
import { BlockNoteView } from '@blocknote/mantine';
import { getDefaultReactSlashMenuItems, SideMenuController, SuggestionMenuController, useCreateBlockNote } from '@blocknote/react';
import { getMultiColumnSlashMenuItems } from '@blocknote/xl-multi-column';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { PageDetail, TreePage } from '../api';
import { useLocale, useT } from '../i18n';
import { currentUser } from '../me';
import { applyMeta, clearRoomView, loadPage, setRoomView, usePageState } from '../page/page-state';
import { refreshTree } from '../shell/tree-store';
import { useResolvedTheme } from '../theme';
import { avatarColor } from '../ui/avatar-model';
import { EditorPageContext } from './blocks/page-ref';
import { EditorSideMenu } from './blocks/table';
import { editorOptions } from './options';
import { openRoom, type Room } from './room';
import { StatusBanner } from './StatusBanner';

// The page body (spec §6 Sayfa, §9): BlockNote bound to the page's live room. Everyone in the
// room types into one Yjs document; other people's cursors show their name while they are
// active. This module is the lazy chunk: BlockNote, Mantine and the serif font load only when
// a page opens. The room's state goes to page-state.ts, where the page view and the topbar
// read it. Typing waits for the first sync, so an empty local document never competes with
// the room's first block; after that, edits made while reconnecting merge when it is back.

const PALETTE = new Set(['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red', 'teal']);

/**
 * Another person's cursor: a caret in their palette colour and their name on it. The colour
 * comes from their presence, so only a palette name is used (anything else is gray); the name
 * is the one the room stamped from their account.
 */
function renderCursor(user: CollaborationUser): HTMLElement {
  const color = typeof user.color === 'string' && PALETTE.has(user.color) ? user.color : 'gray';
  const base = document.createElement('span');
  base.classList.add('bn-collaboration-cursor__base');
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

  useEffect(() => {
    const r = openRoom(page.id);
    let syncs = 0;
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
    const offCustom = r.onCustom((msg) => {
      // The write right changed (level raised or lowered, page trashed or restored): the page is
      // read again, so the body, the "⋯" options and the lock buttons follow the new level.
      if (msg.type === 'readonly' || msg.type === 'writable') {
        setRoomView(page.id, { readonly: msg.type === 'readonly' });
        void loadPage(page.id);
      } else if (msg.type === 'too_large') setRoomView(page.id, { tooLarge: true });
      else {
        const { type: _type, ...meta } = msg;
        applyMeta(page.id, meta);
      }
    });
    setRoom(r);
    return () => {
      offStatus();
      offEnded();
      offCustom();
      r.destroy();
      clearRoomView(page.id);
      setRoom(null);
    };
  }, [page.id]);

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
  const editor = useCreateBlockNote(
    editorOptions({
      locale,
      label: m.editor.body,
      reducedMotion: reducedMotion(),
      provider: room.provider,
      fragment: room.fragment,
      user: { name: me?.name ?? '', color: avatarColor(me?.id ?? '') },
      renderCursor,
    }),
    [room, locale],
  );

  const slashItems = useMemo(
    () => async (query: string) =>
      filterSuggestionItems(combineByGroup(getDefaultReactSlashMenuItems(editor), getMultiColumnSlashMenuItems(editor)), query),
    [editor],
  );

  return (
    <div className="page-editor" data-testid="page-editor" data-synced={synced ? 'true' : 'false'}>
      <StatusBanner room={state.room} />
      <EditorPageContext.Provider value={pageId}>
        <BlockNoteView
          editor={editor}
          editable={editable && synced && !state.room.ended}
          theme={theme}
          className="ern-editor"
          slashMenu={false}
          sideMenu={false}
        >
          <SuggestionMenuController triggerCharacter="/" getItems={slashItems} />
          <SideMenuController sideMenu={EditorSideMenu} />
        </BlockNoteView>
      </EditorPageContext.Provider>
    </div>
  );
}
