import type { BlockNoteEditorOptions } from '@blocknote/core';
import { editorHost, type AnyEditor } from './actions';
import { isChildOf, trashedByBlock } from './subpage-sync';

// Paste (parity 2.7 "Bağlantı", 2.8 "Markdown yapıştırma", "URL yapıştırma seçenekleri"):
// - plain text is read as markdown (BlockNote's handler with `plainTextAsMarkdown`), so pasted
//   "# Başlık" and "- madde" become blocks;
// - ⌘⇧V / Ctrl+Shift+V pastes plain text as it is (the browser sends only text/plain; the
//   shortcut marks the next paste, editor-keys.ts);
// - a bare web address pasted onto selected text makes that text a link;
// - a bare web address pasted elsewhere goes in as a link, and a small menu offers "Bağlantı
//   olarak bırak", "Yer imi oluştur" and, for an ErNation page address, "Bahsetme"
//   (PageEditor draws it from `onUrlPasted`);
// - a subpage block copied from another page goes in as a link to that page (`pageLink`): a page
//   has one parent, and only there is its block the page (P4-R17 b, subpage-sync.ts). In the
//   parent itself, and for a block this browser cut (its page is in the trash until the paste
//   brings it back, as before), it stays a subpage block.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PasteHandler = NonNullable<BlockNoteEditorOptions<any, any, any>['pasteHandler']>;

/** A paste right after ⌘⇧V is plain text. */
let plainUntil = 0;
export const markPlainPaste = () => {
  plainUntil = Date.now() + 1500;
};

/** The address when `text` is one bare http(s) web address, else null. */
export function bareUrl(text: string): string | null {
  const t = text.trim();
  if (!t || /\s/.test(t) || t.length > 2048) return null;
  try {
    const u = new URL(t);
    return u.protocol === 'http:' || u.protocol === 'https:' ? t : null;
  } catch {
    return null;
  }
}

/** The page id of an ErNation page address on this origin (`/p/<id>`, with or without a block anchor). */
export function pageIdOfUrl(url: string, origin: string): string | null {
  try {
    const u = new URL(url);
    if (u.origin !== origin) return null;
    const m = /^\/p\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i.exec(u.pathname);
    return m ? m[1]!.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Where a pasted address landed: the link's range in the document. */
export type PastedUrl = { url: string; from: number; to: number };

/**
 * BlockNote's own clipboard HTML (`blocknote/html`) with every subpage block whose page `keep`
 * refuses turned into a page link to the same page (props `pageId` and `label` are shared); null
 * when nothing changed.
 */
export function linkForeignSubpages(html: string, keep: (pageId: string) => boolean): string | null {
  if (!html.includes('subpage')) return null;
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  let changed = false;
  for (const el of doc.querySelectorAll('[data-content-type="subpage"]')) {
    const id = el.getAttribute('data-page-id') ?? '';
    if (!id || keep(id)) continue;
    el.setAttribute('data-content-type', 'pageLink');
    changed = true;
  }
  return changed ? doc.body.innerHTML : null;
}

export function pasteHandler(onUrlPasted: (editor: AnyEditor, pasted: PastedUrl) => void): PasteHandler {
  return ({ event, editor, defaultPasteHandler }) => {
    const text = event.clipboardData?.getData('text/plain') ?? '';
    const ed = editor as unknown as AnyEditor;
    const internal = event.clipboardData?.getData('blocknote/html') ?? '';
    if (internal) {
      const host = editorHost(ed)?.pageId;
      const linked = linkForeignSubpages(internal, (id) => isChildOf(id, host) || trashedByBlock(id));
      if (linked !== null) {
        ed.pasteHTML(linked, true);
        return true;
      }
    }
    const inCode = !!ed.prosemirrorState.selection.$from.parent.type.spec.code;
    if (text && Date.now() < plainUntil) {
      plainUntil = 0;
      ed.pasteText(text);
      return true;
    }
    const url = inCode ? null : bareUrl(text);
    // Only a plain-text address: copying a link from a page gives HTML, which pastes as it is.
    if (url && !event.clipboardData?.types.includes('blocknote/html')) {
      const sel = ed.prosemirrorState.selection;
      if (!sel.empty) {
        ed.createLink(url);
        return true;
      }
      const from = sel.from;
      ed.insertInlineContent([{ type: 'link', href: url, content: url }] as never);
      onUrlPasted(ed, { url, from, to: ed.prosemirrorState.selection.from });
      return true;
    }
    return defaultPasteHandler({ plainTextAsMarkdown: true }) ?? false;
  };
}
