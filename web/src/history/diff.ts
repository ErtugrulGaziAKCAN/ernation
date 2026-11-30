import { createExtension } from '@blocknote/core';
import { blocksToText, type Block } from '@ernation/shared';
import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';

// "Değişiklikleri göster" in the version history (Plan 3 Task 10): a block-level comparison of the
// shown version with the one before it. BlockNote's own DiffVersioningExtension (@blocknote/core/y)
// imports the Yjs 14 packages (@y/y, @y/prosemirror), which ErNation does not install (one Yjs,
// 13.6.33), so this extension takes its place under the same key (`diffVersioning`): the Yjs
// versioning adapter calls `renderDiff(shown, older)` after it put the shown version in the editor.
// Blocks whose id is new get `ern-diff-added`, blocks whose own content changed `ern-diff-changed`,
// and blocks missing from it come back struck through (`ern-diff-removed`) where they stood. Only
// decorations: the shown document is not touched, and they go with the next version shown.

export type RemovedBlock = { id: string; text: string; /** The first block after it that is still there; null: the end. */ before: string | null };
export type BlockDiff = { added: Set<string>; changed: Set<string>; removed: RemovedBlock[] };

/** Every block in document order (children after their parent). */
function flatten(blocks: Block[], out: Block[] = []): Block[] {
  for (const b of blocks) {
    out.push(b);
    flatten(b.children, out);
  }
  return out;
}

/** A block's own content: its type, props and inline content (not its children). */
const own = (b: Block) => JSON.stringify([b.type, b.props, b.content ?? null]);

export function diffBlocks(shown: Block[], older: Block[]): BlockDiff {
  const now = flatten(shown);
  const before = flatten(older);
  const nowById = new Map(now.map((b) => [b.id, b]));
  const beforeById = new Map(before.map((b) => [b.id, b]));
  const added = new Set<string>();
  const changed = new Set<string>();
  for (const b of now) {
    const old = beforeById.get(b.id);
    if (!old) added.add(b.id);
    else if (own(old) !== own(b)) changed.add(b.id);
  }
  const removed: RemovedBlock[] = [];
  before.forEach((b, i) => {
    if (nowById.has(b.id)) return;
    const next = before.slice(i + 1).find((x) => nowById.has(x.id));
    removed.push({ id: b.id, text: blocksToText([{ ...b, children: [] }]).trim(), before: next?.id ?? null });
  });
  return { added, changed, removed };
}

function removedWidget(r: RemovedBlock): HTMLElement {
  const box = document.createElement('div');
  box.className = 'ern-diff-removed';
  box.dataset.blockId = r.id;
  box.contentEditable = 'false';
  const del = document.createElement('del');
  del.textContent = r.text;
  box.append(del);
  return box;
}

function decorations(doc: PMNode, diff: BlockDiff): DecorationSet {
  const decos: Decoration[] = [];
  const at = new Map<string, number>();
  let end = 0;
  doc.descendants((node, pos) => {
    if (node.type.name === 'blockGroup' && end === 0) end = pos + node.nodeSize - 1;
    if (node.type.name !== 'blockContainer') return true;
    const id = node.attrs.id as string;
    at.set(id, pos);
    if (diff.added.has(id)) decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'ern-diff-added' }));
    else if (diff.changed.has(id)) decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'ern-diff-changed' }));
    return true;
  });
  diff.removed.forEach((r, i) => {
    if (!r.text) return; // nothing to strike through (an empty line, a media block without a caption)
    const pos = r.before !== null ? at.get(r.before) : undefined;
    decos.push(Decoration.widget(pos ?? end, () => removedWidget(r), { side: -1, key: `ern-removed-${r.id}`, ignoreSelection: true, marks: [], index: i } as never));
  });
  return DecorationSet.create(doc, decos);
}

const diffKey = new PluginKey('ernDiff');

type ViewHolder = { prosemirrorView?: { state: { tr: { setMeta(k: PluginKey, v: unknown): unknown } }; dispatch(tr: unknown): void } };

export const blockDiffExtension = createExtension(({ editor }: { editor: ViewHolder }) => {
  let diff: BlockDiff | null = null;
  const refresh = () => {
    const view = editor.prosemirrorView;
    if (view) view.dispatch(view.state.tr.setMeta(diffKey, true));
  };
  return {
    key: 'diffVersioning',
    prosemirrorPlugins: [
      new Plugin({
        key: diffKey,
        props: { decorations: (state) => (diff ? decorations(state.doc, diff) : null) },
      }),
    ],
    /** Called by the Yjs versioning adapter once the shown version is in the editor. */
    renderDiff(shown: Block[], older: Block[]) {
      diff = diffBlocks(shown, older);
      refresh();
    },
    /** The next version is shown without a comparison, or the preview closed. */
    clear() {
      if (!diff) return;
      diff = null;
      refresh();
    },
  };
});
