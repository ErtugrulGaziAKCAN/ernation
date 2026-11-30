import { createExtension } from '@blocknote/core';
import { Plugin } from 'prosemirror-state';
import { copyFiles, isForeignFile } from '../page/file-copies';
import { editorHost, type AnyEditor } from './actions';

/**
 * Blocks pasted or dropped into this page from another page keep their files' old addresses:
 * after such a transaction the media blocks it inserted that hold another page's file get a copy
 * under this page, and their address is rewritten (if they still hold the old one).
 */
export const carryPastedFiles = createExtension(({ editor }: { editor: AnyEditor }) => ({
  key: 'ernCarryPastedFiles',
  prosemirrorPlugins: [
    new Plugin({
      appendTransaction(trs, _old, state) {
        const pageId = editorHost(editor)?.pageId;
        const tr = trs.find((t) => t.docChanged && (t.getMeta('uiEvent') === 'paste' || t.getMeta('uiEvent') === 'drop'));
        if (!pageId || !tr) return null;
        const ranges: [number, number][] = [];
        tr.mapping.maps.forEach((map, i) =>
          map.forEach((_a, _b, from, to) => {
            const rest = tr.mapping.slice(i + 1);
            ranges.push([rest.map(from, -1), rest.map(to, 1)]);
          }),
        );
        const found: { id: string; url: string }[] = [];
        for (const [from, to] of ranges) {
          state.doc.nodesBetween(Math.max(0, from), Math.min(state.doc.content.size, to), (node) => {
            if (node.type.name !== 'blockContainer') return true;
            const content = node.firstChild;
            const url = content?.attrs.url;
            if (isForeignFile(url, pageId) && typeof node.attrs.id === 'string') found.push({ id: node.attrs.id, url: url as string });
            return true;
          });
        }
        if (found.length) setTimeout(() => void rewritePasted(editor, pageId, found));
        return null;
      },
    }),
  ],
}));

async function rewritePasted(editor: AnyEditor, pageId: string, found: { id: string; url: string }[]) {
  const copies = await copyFiles(
    found.map((f) => f.url),
    pageId,
  );
  for (const { id, url } of found) {
    const copy = copies.get(url);
    const block = editor.getBlock(id) as { props: Record<string, unknown> } | undefined;
    if (copy && block?.props.url === url) editor.updateBlock(id, { props: { url: copy } } as never);
  }
}
