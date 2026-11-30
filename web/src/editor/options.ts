import { withCollaboration, type CollaborationUser } from '@blocknote/core/yjs';
import { multiColumnDropCursor } from '@blocknote/xl-multi-column';
import type * as Y from 'yjs';
import type { Locale } from '../i18n';
import { dictionary } from './dictionary';
import { listMarkers } from './list-markers';
import { editorSchema } from './schema';
import { sourceKeys } from './source-keys';

// The live editor's BlockNote options, shared by PageEditor and the open-time test
// (web/test/editor-open.test.tsx): the schema, the dictionary, columns made by dropping a block
// beside another (multi-column drop cursor), simple tables with header rows and columns, cell
// colours and merged cells (parity 2.6 "Basit tablo"), numbered list markers by depth, Enter on
// a selected equation or diagram opening its source, and the room's Yjs document.

type Provider = Parameters<typeof withCollaboration>[0]['collaboration']['provider'];

export function editorOptions(args: {
  locale: Locale;
  label: string;
  reducedMotion: boolean;
  provider: Provider;
  fragment: Y.XmlFragment;
  user: { name: string; color: string };
  renderCursor?: (user: CollaborationUser) => HTMLElement;
}) {
  return withCollaboration({
    schema: editorSchema,
    dictionary: dictionary(args.locale),
    animations: !args.reducedMotion,
    dropCursor: multiColumnDropCursor,
    tables: { splitCells: true, cellBackgroundColor: true, cellTextColor: true, headers: true },
    extensions: [listMarkers, sourceKeys],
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
