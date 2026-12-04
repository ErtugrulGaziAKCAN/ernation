import type { VersionStorage } from '@blocknote/core/extensions';
import { withCollaboration, YjsVersioningExtension, type CollaborationUser } from '@blocknote/core/yjs';
import { multiColumnDropCursor } from '@blocknote/xl-multi-column';
import type * as Y from 'yjs';
import { messages, type Locale } from '../i18n';
import { createExtension, type User } from '@blocknote/core';
import { CommentsExtension, type ThreadStore } from '@blocknote/core/comments';
import { commentSchema } from '../comments/comment-schema';
import { Plugin } from 'prosemirror-state';
import { editorHost } from './actions';
import { carryPastedFiles } from './carry-files';
import { blockDiffExtension } from '../history/diff';
import { dictionary } from './dictionary';
import { editorKeys } from './editor-keys';
import { listMarkers } from './list-markers';
import { markdownShortcuts } from './markdown-rules';
import { pasteHandler } from './paste';
import { editorSchema } from './schema';
import { blockFlashExtension, blockSelectionExtension } from './selection';
import { sourceKeys } from './source-keys';

/**
 * Alt/Option held when a dragged block is dropped leaves a copy behind (Notion; ProseMirror's
 * own key is ⌥ on a Mac, Ctrl elsewhere). The copy arrives with the dragged blocks' ids, so the
 * blocks the drop inserted that repeat an id elsewhere in the page get new ones.
 */
const altDragCopies = createExtension({
  key: 'ernAltDragCopies',
  prosemirrorPlugins: [
    new Plugin({
      props: { dragCopies: (event: DragEvent) => event.altKey },
      appendTransaction(trs, _old, state) {
        const drop = trs.find((t) => t.getMeta('uiEvent') === 'drop' && t.docChanged);
        if (!drop) return null;
        // Where the drop put content, in the final document.
        const ranges: [number, number][] = [];
        drop.mapping.maps.forEach((map, i) =>
          map.forEach((_a, _b, from, to) => {
            const rest = drop.mapping.slice(i + 1);
            ranges.push([rest.map(from, -1), rest.map(to, 1)]);
          }),
        );
        const inside = (pos: number) => ranges.some(([a, b]) => pos >= a && pos < b);
        const seen = new Map<string, number>();
        state.doc.descendants((node, pos) => {
          if (node.type.name === 'blockContainer' && typeof node.attrs.id === 'string') seen.set(node.attrs.id, (seen.get(node.attrs.id) ?? 0) + 1);
        });
        const tr = state.tr;
        state.doc.descendants((node, pos) => {
          if (node.type.name !== 'blockContainer' || !inside(pos) || (seen.get(node.attrs.id) ?? 0) < 2) return;
          seen.set(node.attrs.id, seen.get(node.attrs.id)! - 1);
          tr.setNodeMarkup(pos, undefined, { ...node.attrs, id: crypto.randomUUID() });
        });
        return tr.docChanged ? tr : null;
      },
    }),
  ],
});

// The live editor's BlockNote options, shared by PageEditor and the open-time test
// (web/test/editor-open.test.tsx): the schema, the dictionary, columns made by dropping a block
// beside another (multi-column drop cursor), simple tables with header rows and columns, cell
// colours and merged cells (parity 2.6 "Basit tablo"), numbered list markers by depth, Enter on
// a selected equation or diagram opening its source, the menus' keys and markdown shortcuts
// (Task 7: editor-keys.ts, selection.ts, markdown-rules.ts), paste (paste.ts), file uploads of the
// media blocks (Task 9: uploads.ts), the room's Yjs document and its version history (Task 10:
// BlockNote's Yjs versioning with our storage, history/storage.ts, and block-level comparison,
// history/diff.ts), and the comments (Plan 6 Task 4: BlockNote's comments over the room's threads,
// comments/thread-store.ts, with our comment schema, comments/comment-schema.ts).

type Provider = Parameters<typeof withCollaboration>[0]['collaboration']['provider'];

export function editorOptions(args: {
  locale: Locale;
  label: string;
  reducedMotion: boolean;
  provider: Provider;
  fragment: Y.XmlFragment;
  user: { name: string; color: string };
  renderCursor?: (user: CollaborationUser) => HTMLElement;
  /** Uploads a media block's file (uploads.ts); its address goes in the block. */
  uploadFile?: (file: File) => Promise<string>;
  /** The page's version history (history/storage.ts); without it the editor has none. */
  history?: VersionStorage<Uint8Array>;
  /** Comments (Plan 6 Task 4): the page's thread store and the authors' names (comments/thread-store.ts); without them the editor has none. */
  comments?: { threadStore: ThreadStore; resolveUsers: (ids: string[]) => Promise<User[]> };
}) {
  return withCollaboration({
    schema: editorSchema,
    dictionary: dictionary(args.locale),
    animations: !args.reducedMotion,
    dropCursor: multiColumnDropCursor,
    tables: { splitCells: true, cellBackgroundColor: true, cellTextColor: true, headers: true },
    extensions: [
      listMarkers, sourceKeys, editorKeys(), blockSelectionExtension(), blockFlashExtension, altDragCopies, carryPastedFiles(), ...markdownShortcuts,
      ...(args.history ? [YjsVersioningExtension({ storage: args.history, scrollToFirstChange: false }), blockDiffExtension(() => messages().history)] : []),
      ...(args.comments ? [CommentsExtension({ threadStore: args.comments.threadStore, resolveUsers: args.comments.resolveUsers, schema: commentSchema })] : []),
    ],
    pasteHandler: pasteHandler((editor, pasted) => editorHost(editor)?.openPastedUrl(pasted)),
    ...(args.uploadFile ? { uploadFile: args.uploadFile } : {}),
    domAttributes: { editor: { 'aria-label': args.label, 'data-testid': 'editor-body' } },
    collaboration: {
      provider: args.provider,
      fragment: args.fragment,
      user: args.user,
      showCursorLabels: 'activity',
      ...(args.renderCursor ? { renderCursor: args.renderCursor } : {}),
    },
  });
}
