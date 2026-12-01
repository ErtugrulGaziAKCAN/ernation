import { api, ApiError } from '../api';
import { messages } from '../i18n';
import { refreshTree, treeModel } from '../shell/tree-store';
import { toast } from '../ui/toast';
import { editorHost, type AnyEditor } from './actions';

// Notion parity (F7): a subpage block is its page. Deleting the block in the editor moves the
// page to the trash; bringing the block back (⌘Z, redo of an undo, a paste of a cut block) restores
// the page. Only in the page's parent (P4-R17 a): a subpage block anywhere else (one pasted into
// another page, Plan 3 R29 N6) is a link, and deleting it only removes the block. Only this
// person's own changes count (typing, a paste, undo/redo): a change that arrives from the room
// (someone else's editor, a server move that unlinks the block, a version restore) never trashes
// or restores anything, so the server's relinking and this never loop.
// A block "Taşı" carries to another page leaves through moveBlockTo, which says so first.

type ChangedBlock = { type: string; props: Record<string, unknown>; children?: ChangedBlock[] };
/** What BlockNote's onChange reports (`getChanges()`), as far as this needs it. */
export type BlockChange = { type: 'insert' | 'delete' | 'update' | 'move'; block: ChangedBlock; source: { type: string } };

/** The subpage page ids in a block and below it. */
function subpagesIn(block: ChangedBlock, into: Set<string>): Set<string> {
  if (block.type === 'subpage' && typeof block.props.pageId === 'string' && block.props.pageId) into.add(block.props.pageId);
  for (const c of block.children ?? []) subpagesIn(c, into);
  return into;
}

/**
 * The pages one editor change trashes and restores: subpage blocks this person deleted (not
 * inserted again in the same change, which is a move inside the page) are trashed, unless their
 * block was carried away (`leaving`) or another block of the page is still there (`stillLinked`); subpage blocks that came back whose page this editor
 * trashed (`trashedHere`) are restored. Remote changes count for nothing.
 */
export function subpageEffects(
  changes: BlockChange[],
  trashedHere: ReadonlySet<string>,
  leaving: ReadonlySet<string>,
  stillLinked: (pageId: string) => boolean = () => false,
  /** Whether the page is a child of the page this editor shows (the tree's parent_id); only then is its block the page. */
  childHere: (pageId: string) => boolean = () => true,
): { trash: string[]; restore: string[] } {
  const deleted = new Set<string>();
  const inserted = new Set<string>();
  for (const c of changes) {
    if (c.source.type === 'yjs-remote') continue;
    if (c.type === 'delete') subpagesIn(c.block, deleted);
    else if (c.type === 'insert') subpagesIn(c.block, inserted);
  }
  // Another block of the same page left in the page (a "Çoğalt" copy): the page stays.
  const trash = [...deleted].filter((id) => !inserted.has(id) && !leaving.has(id) && !stillLinked(id) && childHere(id));
  const restore = [...inserted].filter((id) => !deleted.has(id) && trashedHere.has(id));
  return { trash, restore };
}

/** Pages whose subpage block "Taşı" is carrying away: their block's delete is not a trash. */
const leaving = new Set<string>();
/** Pages this browser trashed by deleting their block (so bringing the block back restores them). */
const trashedHere = new Set<string>();

/** Whether this browser trashed the page by deleting (or cutting) its block: a paste of it brings the page back (paste.ts). */
export const trashedByBlock = (pageId: string) => trashedHere.has(pageId);

/**
 * Whether page `pageId` is a child of page `hostId` in the sidebar tree. A page the tree does not
 * hold (not loaded yet, or below a database row) counts as not: its block is then only removed,
 * never its page (a missed trash is undone by hand; a wrong one is not seen).
 */
export function isChildOf(pageId: string, hostId: string | undefined): boolean {
  const p = treeModel()?.byId.get(pageId);
  return hostId !== undefined && p?.parent_kind === 'page' && p.parent_id === hostId;
}

/** "Taşı" removes a subpage block it moved: not a delete of the page. */
export function markSubpageLeaving(pageId: string): () => void {
  leaving.add(pageId);
  return () => leaving.delete(pageId);
}

/** Follows this person's changes in `editor` and trashes / restores the pages of subpage blocks. */
export function watchSubpageBlocks(editor: AnyEditor): () => void {
  return editor.onChange((_e, ctx) => {
    let linked: Set<string> | null = null;
    const stillLinked = (id: string) =>
      (linked ??= subpagesIn({ type: 'root', props: {}, children: editor.document as unknown as ChangedBlock[] }, new Set())).has(id);
    const host = editorHost(editor)?.pageId;
    const { trash, restore } = subpageEffects(ctx.getChanges() as unknown as BlockChange[], trashedHere, leaving, stillLinked, (id) => isChildOf(id, host));
    for (const id of trash) {
      trashedHere.add(id);
      api.trashPage(id).then(
        () => {
          toast(messages().rowMenu.trashed);
          void refreshTree();
        },
        (e: unknown) => {
          trashedHere.delete(id);
          // A page already gone (purged, or trashed with its parent) needs no word.
          if (!(e instanceof ApiError && e.status === 404)) toast((e as Error).message || messages().unexpected);
        },
      );
    }
    for (const id of restore) {
      trashedHere.delete(id);
      api.restorePage(id).then(
        () => {
          toast(messages().trash.restored);
          void refreshTree();
        },
        (e: unknown) => toast((e as Error).message || messages().unexpected),
      );
    }
    // Remote transactions included: Yjs undo/redo arrives as one (y-prosemirror marks it a change
    // origin too); subpageEffects keeps only this person's sources and drops `yjs-remote`.
  }, true);
}
