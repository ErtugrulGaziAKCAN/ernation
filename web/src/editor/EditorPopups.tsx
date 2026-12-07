import { ShowSelectionExtension } from '@blocknote/core/extensions';
import { Bookmark, AtSign, Link } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { LinkedViewPicker } from '../database/LinkedViewPicker';
import { useT, type Messages } from '../i18n';
import { PagePicker } from '../shell/MovePicker';
import { useTree } from '../shell/tree-store';
import { MenuItem, Popover, type Anchor } from '../ui/Popover';
import {
  applyTextColor,
  editorHost,
  COLORS,
  conversionNow,
  insertLinkedView,
  onConversion,
  focusTextLater,
  lastColor,
  moveBlockTo,
  TURN_INTO,
  turnInto,
  turnIntoKeyOf,
  type AnyEditor,
  type TextColor,
} from './actions';
import { BlockMenu, Swatch, turnIntoTitle } from './BlockMenu';
import { fillBookmark } from './blocks/bookmark';
import { isoDay } from './mention-menus';
import { reactToText } from '../comments/anchors';
import { EmojiPanel } from '../page/IconPicker';
import type { PastedUrl } from './paste';

// The editor's floating menus that outlive the element that opened them, drawn by PageEditor:
// the block menu, the page pickers of "Taşı" and "Sayfaya bağlantı", the database picker of
// "Bağlantılı görünüm", the date picker of "@",
// the selection toolbar's Dönüştür / Bağlantı / Renk menus, a file block's Başlık / Alternatif
// metin / Bağlantı ekle field, the menu after a pasted address and the emoji picker of "Tepki ekle"
// (Plan 6 Task 4: comments/ReactionChips.tsx draws the reactions it makes).
// Each is our Popover (focus inside, Esc and a press outside close it); when one closes the
// caret goes back to the text.

export type ToolbarMenu =
  | { kind: 'turnInto'; anchor: DOMRect; blockIds: string[] }
  | { kind: 'color'; anchor: DOMRect }
  | { kind: 'link'; anchor: DOMRect }
  /** A file block's Başlık, Alternatif metin or Bağlantı ekle (Task 9). */
  | { kind: 'mediaText'; prop: 'caption' | 'alt' | 'link'; blockId: string; anchor: DOMRect }
  /** "Tepki ekle" (Plan 6 Task 4): the emoji picker for the text selected when it opened. */
  | { kind: 'reaction'; anchor: DOMRect; selection: { anchor: number; head: number } };

export type EditorPopup =
  | { kind: 'blockMenu'; blockId: string; anchor: Anchor }
  | { kind: 'move'; blockId: string; anchor: Anchor }
  | { kind: 'pageLink'; blockId: string; anchor: Anchor }
  | { kind: 'linkedView'; blockId: string; anchor: Anchor }
  | { kind: 'date'; anchor: Anchor }
  | { kind: 'paste'; anchor: Anchor; pasted: PastedUrl; pageId: string | null }
  | ToolbarMenu;

/** Where the caret is, for menus that open at it. */
export function caretRect(editor: AnyEditor): DOMRect {
  const view = editor.prosemirrorView;
  try {
    const c = view?.coordsAtPos(view.state.selection.head);
    if (c) return new DOMRect(c.left, c.top, 0, c.bottom - c.top);
  } catch {
    // fall through
  }
  return editor.domElement?.getBoundingClientRect() ?? new DOMRect();
}

/** Keeps the selection drawn while a toolbar menu has the focus. */
function useShownSelection(editor: AnyEditor, on: boolean) {
  useEffect(() => {
    if (!on) return;
    const ext = editor.getExtension(ShowSelectionExtension);
    ext?.showSelection(true, 'ern-toolbar-menu');
    return () => ext?.showSelection(false, 'ern-toolbar-menu');
  }, [editor, on]);
}

function TextColorMenu({ editor, anchor, m, onClose }: { editor: AnyEditor; anchor: Anchor; m: Messages; onClose: () => void }) {
  const last = lastColor();
  const pick = (c: TextColor) => {
    onClose();
    editor.focus();
    editorHost(editor)?.restoreSelection?.();
    applyTextColor(editor, c);
  };
  const name = (c: TextColor) =>
    c.kind === 'text'
      ? c.color === 'default'
        ? m.editor.blockMenu.default
        : m.colors[c.color]
      : m.editor.slash.background(c.color === 'default' ? m.editor.blockMenu.default : m.colors[c.color]);
  return (
    <Popover anchor={anchor} onClose={onClose} role="menu" label={m.editor.toolbar.color} width={220} className="ern-color-menu">
      {last && (
        <>
          <div className="menu-heading">{m.editor.toolbar.lastUsed}</div>
          <MenuItem
            icon={<Swatch {...(last.kind === 'text' ? { text: last.color } : { background: last.color })} />}
            label={name(last)}
            onSelect={() => pick(last)}
          />
        </>
      )}
      <div className="menu-heading">{m.editor.blockMenu.textColors}</div>
      {(['default', ...COLORS] as const).map((c) => (
        <MenuItem key={`t-${c}`} icon={<Swatch text={c} />} label={name({ kind: 'text', color: c })} onSelect={() => pick({ kind: 'text', color: c })} />
      ))}
      <div className="menu-heading">{m.editor.blockMenu.backgrounds}</div>
      {(['default', ...COLORS] as const).map((c) => (
        <MenuItem key={`b-${c}`} icon={<Swatch background={c} />} label={name({ kind: 'background', color: c })} onSelect={() => pick({ kind: 'background', color: c })} />
      ))}
    </Popover>
  );
}

/** What a typed address links to: http(s), mailto and tel as typed, a bare host as https; any other scheme (javascript:, data:) nothing. */
export function linkHref(v: string): string | null {
  if (!v) return null;
  if (/^(https?:|mailto:|tel:)/i.test(v) || v.startsWith('/')) return v;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v) && !/^[^:/]+:\d/.test(v)) return null;
  return `https://${v}`;
}

function LinkEditor({ editor, anchor, m, onClose }: { editor: AnyEditor; anchor: Anchor; m: Messages; onClose: () => void }) {
  const [url, setUrl] = useState(() => editor.getSelectedLinkUrl() ?? '');
  const apply = () => {
    const v = url.trim();
    onClose();
    editor.focus();
    editorHost(editor)?.restoreSelection?.();
    const href = linkHref(v);
    if (href) editor.createLink(href);
  };
  return (
    <Popover anchor={anchor} onClose={onClose} label={m.editor.toolbar.link} width={300}>
      <form
        className="ern-link-form"
        onSubmit={(e) => {
          e.preventDefault();
          apply();
        }}
      >
        <input autoFocus className="text-input" aria-label={m.editor.toolbar.link} placeholder={m.editor.toolbar.linkPlaceholder} value={url} onChange={(e) => setUrl(e.target.value)} />
      </form>
    </Popover>
  );
}

/** Başlık, Alternatif metin or Bağlantı ekle of a file block: one field, Enter keeps it (empty removes it). */
function MediaTextEditor({ editor, popup, m, onClose }: { editor: AnyEditor; popup: Extract<EditorPopup, { kind: 'mediaText' }>; m: Messages; onClose: () => void }) {
  const t = m.editor.media;
  const label = popup.prop === 'caption' ? t.caption : popup.prop === 'alt' ? t.altText : t.addLink;
  const placeholder = popup.prop === 'caption' ? t.captionPlaceholder : popup.prop === 'alt' ? t.altPlaceholder : t.linkPlaceholder;
  const [value, setValue] = useState(() => String((editor.getBlock(popup.blockId) as { props: Record<string, unknown> } | undefined)?.props[popup.prop] ?? ''));
  const [error, setError] = useState(false);
  const apply = () => {
    let v = value.trim();
    if (popup.prop === 'link' && v) {
      const href = linkHref(v);
      if (!href || !/^https?:/i.test(href)) {
        setError(true);
        return;
      }
      v = href;
    }
    onClose();
    if (editor.getBlock(popup.blockId)) editor.updateBlock(popup.blockId, { props: { [popup.prop]: v } } as never);
  };
  return (
    <Popover anchor={popup.anchor} onClose={onClose} label={label} width={300}>
      <form
        className="ern-link-form"
        onSubmit={(e) => {
          e.preventDefault();
          apply();
        }}
      >
        <input
          autoFocus
          className="text-input"
          aria-label={label}
          placeholder={placeholder}
          value={value}
          aria-invalid={error}
          onChange={(e) => {
            setValue(e.target.value);
            setError(false);
          }}
        />
        {error && (
          <p className="form-error" role="alert">
            {t.invalidLink}
          </p>
        )}
      </form>
    </Popover>
  );
}

function DatePicker({ editor, anchor, m, onClose }: { editor: AnyEditor; anchor: Anchor; m: Messages; onClose: () => void }) {
  const [date, setDate] = useState(isoDay(0));
  const insert = () => {
    onClose();
    editor.focus();
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) editor.insertInlineContent([{ type: 'mention', props: { kind: 'date', date } }, ' '] as never);
  };
  return (
    <Popover anchor={anchor} onClose={onClose} label={m.editor.mention.dateTitle} width={240}>
      <form
        className="ern-date-form"
        onSubmit={(e) => {
          e.preventDefault();
          insert();
        }}
      >
        <input autoFocus type="date" className="text-input" aria-label={m.editor.mention.dateTitle} value={date} onChange={(e) => setDate(e.target.value)} />
        <button type="submit" className="button primary">
          {m.editor.mention.insert}
        </button>
      </form>
    </Popover>
  );
}

/** After a bare address was pasted: keep the link, make a bookmark, or (an ErNation page) a mention. */
function PasteMenu({ editor, popup, m, onClose }: { editor: AnyEditor; popup: Extract<EditorPopup, { kind: 'paste' }>; m: Messages; onClose: () => void }) {
  const { pasted, pageId } = popup;
  const { model } = useTree();
  /** The pasted link's range now: where it was put, if it is still there. */
  const range = () => {
    const doc = editor.prosemirrorState.doc;
    const { from, to, url } = pasted;
    if (to <= doc.content.size && doc.textBetween(from, to) === url) return { from, to };
    return null;
  };
  const replace = (fn: (from: number, to: number) => void) => () => {
    onClose();
    editor.focus();
    const r = range();
    if (r) fn(r.from, r.to);
  };
  const mention = replace((from, to) => {
    // By id only (P5b-R45): the page's title is drawn per reader.
    editor.prosemirrorView?.dispatch(editor.prosemirrorState.tr.replaceWith(from, to, editor.pmSchema.nodes.mention!.create({ kind: 'page', id: pageId, date: '', label: '' })));
  });
  const bookmark = replace((from, to) => {
    const view = editor.prosemirrorView;
    if (!view) return;
    view.dispatch(view.state.tr.delete(from, to));
    const block = editor.getTextCursorPosition().block as { id: string; content?: unknown };
    const empty = Array.isArray(block.content) && block.content.length === 0;
    const bm = { type: 'bookmark', props: { url: pasted.url } };
    const made = (empty ? editor.replaceBlocks([block.id], [bm as never]).insertedBlocks : editor.insertBlocks([bm as never], block.id, 'after'))[0] as { id: string } | undefined;
    // The link preview fills the card once, here (blocks/bookmark.tsx).
    if (made) void fillBookmark(editor, made.id, pasted.url);
  });
  return (
    <Popover anchor={popup.anchor} onClose={onClose} role="menu" label={m.editor.paste.label} width={240}>
      <MenuItem icon={<Link size={16} />} label={m.editor.paste.keepLink} onSelect={() => (onClose(), editor.focus())} />
      {pageId && model?.byId.has(pageId) && <MenuItem icon={<AtSign size={16} />} label={m.editor.paste.mention} onSelect={mention} />}
      <MenuItem icon={<Bookmark size={16} />} label={m.editor.paste.bookmark} onSelect={bookmark} />
    </Popover>
  );
}

export function EditorPopups({ editor, pageId, popup, onClose }: { editor: AnyEditor; pageId: string; popup: EditorPopup | null; onClose: () => void }) {
  const m = useT();
  const { model } = useTree();
  useShownSelection(editor, popup?.kind === 'color' || popup?.kind === 'link' || popup?.kind === 'turnInto' || popup?.kind === 'reaction');
  if (!popup) return null;
  const back = () => {
    onClose();
    focusTextLater(editor);
  };
  switch (popup.kind) {
    case 'blockMenu':
      return <BlockMenu editor={editor} blockId={popup.blockId} anchor={popup.anchor} onClose={back} />;
    case 'move':
      if (!model) return null;
      return (
        <PagePicker
          anchor={popup.anchor}
          model={model}
          label={m.editor.blockMenu.moveTo}
          placeholder={m.editor.blockMenu.moveSearch}
          exclude={pageId}
          writable
          onClose={back}
          onPick={(p) => void moveBlockTo(editor, popup.blockId, { id: p.id, title: p.title })}
        />
      );
    case 'pageLink':
      if (!model) return null;
      return (
        <PagePicker
          anchor={popup.anchor}
          model={model}
          label={m.editor.slash.items.pageLink.title}
          placeholder={m.editor.blockMenu.moveSearch}
          onClose={back}
          onPick={(p) => {
            const block = { type: 'pageLink', props: { pageId: p.id } };
            const now = editor.getBlock(popup.blockId) as { id: string; content?: unknown } | undefined;
            if (now && Array.isArray(now.content) && now.content.length === 0) editor.replaceBlocks([now.id], [block as never]);
            else if (now) editor.insertBlocks([block as never], now.id, 'after');
          }}
        />
      );
    case 'linkedView':
      if (!model) return null;
      return <LinkedViewPicker anchor={popup.anchor} model={model} onClose={back} onPick={(db) => void insertLinkedView(editor, popup.blockId, db.id)} />;
    case 'date':
      return <DatePicker editor={editor} anchor={popup.anchor} m={m} onClose={back} />;
    case 'paste':
      return <PasteMenu editor={editor} popup={popup} m={m} onClose={back} />;
    case 'color':
      return <TextColorMenu editor={editor} anchor={popup.anchor} m={m} onClose={back} />;
    case 'link':
      return <LinkEditor editor={editor} anchor={popup.anchor} m={m} onClose={back} />;
    case 'mediaText':
      return <MediaTextEditor editor={editor} popup={popup} m={m} onClose={back} />;
    case 'reaction':
      return (
        <Popover anchor={popup.anchor} onClose={back} width={408} label={m.comments.addReaction} className="emoji-picker ern-reaction-picker">
          <EmojiPanel
            m={m}
            hasIcon={false}
            onPick={(emoji) => {
              back();
              if (emoji) void reactToText(editor, popup.selection, emoji);
            }}
          />
        </Popover>
      );
    case 'turnInto': {
      const first = editor.getBlock(popup.blockIds[0] ?? '') as Parameters<typeof turnIntoKeyOf>[0] | undefined;
      const current = first ? turnIntoKeyOf(first) : null;
      return (
        <Popover anchor={popup.anchor} onClose={back} role="menu" label={m.editor.toolbar.turnInto} width={240}>
          {TURN_INTO.filter((k) => k !== 'page' || popup.blockIds.length === 1).map((k) => (
            <MenuItem
              key={k}
              kind="radio"
              checked={k === current}
              label={turnIntoTitle(m, k)}
              onSelect={() => {
                back();
                for (const id of popup.blockIds) turnInto(editor, id, k);
              }}
            />
          ))}
        </Popover>
      );
    }
  }
}


/** "Tablo veritabanına çevriliyor… (200/1000)" while a table becomes a database (Plan 5 Task 10). */
export function ConversionStatus() {
  const m = useT();
  const c = useSyncExternalStore(onConversion, conversionNow, conversionNow);
  if (!c) return null;
  return (
    <div className="ern-conversion" role="status" aria-live="polite" data-testid="table-conversion">
      {m.database.inline.converting(c.done, c.total)}
    </div>
  );
}
