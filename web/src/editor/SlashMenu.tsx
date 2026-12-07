import { SuggestionMenuController, useBlockNoteEditor, type SuggestionMenuProps } from '@blocknote/react';
import { useEffect, useMemo, useRef, type HTMLAttributes, type ReactNode } from 'react';
import { useT } from '../i18n';
import type { AnyEditor } from './actions';
import { filterSlash, readSlashUse, recordSlashUse, slashItems, type SlashItem } from './slash-items';

// The slash menu (parity 2.8, 2.22 "Slash ve blok menüsü görünümü"): typing "/" (or the "+"
// in the gutter) lists the blocks and actions in groups with headings; each row is 46 px with
// an icon box, the title and a gray line; typing filters (slash-items.ts); "Sonuç yok" when
// nothing matches. The list is BlockNote's suggestion menu, so the caret stays in the text:
// ↑/↓ move the highlighted row (aria-activedescendant), Enter or Tab picks it, Esc closes. The same
// list draws the "@" and "[[" menus (mention-menus.tsx).

/**
 * The kind of a floating element of the editor, written as `data-float` on it: the phone rules
 * (editor.css) dock the ones that take the lower part of the screen above the keyboard (the menus a
 * typed character opens, the link toolbar, the comment composer and thread) and leave the side menu
 * and the selection toolbar where BlockNote puts them.
 */
export type FloatKind = 'suggestion' | 'toolbar' | 'link' | 'side' | 'composer' | 'thread';

/**
 * BlockNote's floating menus and toolbars are layers like our popovers (`data-layer`, ui/layers.ts):
 * they open over the text on purpose, and a popover opened from one stays on top of it.
 *
 * `instant`: the menus a typed character opens ("/", "@", "[[", ":") are shown in full at once. Floating UI
 * otherwise draws them transparent and fades them in from the next animation frame; a page that
 * gets no frame then (a background tab or window, a main thread busy right after the body took the
 * focus) left the "/" typed as text with no menu to see, and only the next "/" showed one (Plan 6
 * Task 13, the smoke's finding 5). Notion's menus appear at once too.
 */
export function floatingLayer(kind: FloatKind, opts: { instant?: boolean } = {}) {
  return {
    elementProps: { 'data-layer': '', 'data-float': kind } as HTMLAttributes<HTMLDivElement>,
    ...(opts.instant ? { useTransitionStylesProps: { initial: {}, duration: 0 } } : {}),
  };
}

export const FLOATING_LAYER = floatingLayer('toolbar');
export const SUGGESTION_LAYER = floatingLayer('suggestion', { instant: true }) as ReturnType<typeof floatingLayer> & { useTransitionStylesProps: { initial: {}; duration: number } };

/** A row of a suggestion menu: its heading when it starts a group, and what it does. */
export type MenuEntry = {
  id: string;
  title: string;
  subtitle?: string;
  heading?: string;
  icon: ReactNode;
  run: () => void;
};

/** The glyph of a colour item's swatch (a letter mark like Notion's, not a word). */
const SWATCH_GLYPH = 'A';

/** The icon box of a slash item: its Lucide icon, or a colour swatch. */
function SlashIcon({ item }: { item: SlashItem }) {
  if (item.swatch) {
    const { text, background } = item.swatch;
    return (
      <span
        className="ern-menu-swatch"
        data-text-color={text ?? 'default'}
        data-background-color={background ?? 'default'}
        aria-hidden
      >
        {SWATCH_GLYPH}
      </span>
    );
  }
  const Icon = item.icon;
  return <Icon size={20} strokeWidth={1.6} aria-hidden />;
}

/**
 * Tab picks the highlighted row, as Enter does (BlockNote's menus know Enter only): without it,
 * Tab went on to the editor, which nested the block or, in a comment box, moved the focus away
 * with the menu still open. It listens where BlockNote's own menu keys do, on the editor before
 * ProseMirror; with no row (or Shift, a modifier, an IME composition) Tab keeps its usual job.
 */
function usePickOnTab(items: MenuEntry[], selectedIndex: number | undefined, onItemClick: ((item: MenuEntry) => void) | undefined) {
  const editor = useBlockNoteEditor();
  const latest = useRef({ items, selectedIndex, onItemClick });
  latest.current = { items, selectedIndex, onItemClick };
  useEffect(() => {
    const el = editor.domElement;
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
      const { items: rows, selectedIndex: at, onItemClick: pick } = latest.current;
      const item = at === undefined ? undefined : rows[at];
      if (!item || !pick) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      pick(item);
    };
    el.addEventListener('keydown', onKey, true);
    return () => el.removeEventListener('keydown', onKey, true);
  }, [editor]);
}

/** The suggestion list: grouped rows, the highlighted one scrolled into view. */
export function SuggestionList({ items, selectedIndex, onItemClick, label, empty }: SuggestionMenuProps<MenuEntry> & { label: string; empty: string }) {
  const list = useRef<HTMLDivElement>(null);
  usePickOnTab(items, selectedIndex, onItemClick);
  useEffect(() => {
    const row = list.current?.querySelector(`#bn-suggestion-menu-item-${selectedIndex}`);
    row?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);
  // Rows grouped under their headings (a group per heading; a filtered list has none).
  const groups: { heading?: string; rows: { item: MenuEntry; index: number }[] }[] = [];
  items.forEach((item, index) => {
    if (item.heading || groups.length === 0) groups.push({ heading: item.heading, rows: [] });
    groups[groups.length - 1]!.rows.push({ item, index });
  });
  const row = ({ item, index }: { item: MenuEntry; index: number }) => (
    <div
      key={item.id}
      id={`bn-suggestion-menu-item-${index}`}
      role="option"
      aria-selected={index === selectedIndex}
      className="ern-slash-item"
      data-key={item.id}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onItemClick?.(item)}
    >
      <span className="ern-slash-icon">{item.icon}</span>
      <span className="ern-slash-text">
        <span className="ern-slash-title">{item.title}</span>
        {item.subtitle && <span className="ern-slash-subtitle">{item.subtitle}</span>}
      </span>
    </div>
  );
  return (
    <div ref={list} id="bn-suggestion-menu" className="ern-slash-menu" role="listbox" aria-label={label} data-testid="suggestion-menu">
      {items.length === 0 && (
        <div className="ern-slash-empty" role="presentation">
          {empty}
        </div>
      )}
      {groups.map((g, i) =>
        g.heading ? (
          <div key={`${g.heading}-${i}`} role="group" aria-label={g.heading}>
            <div className="ern-slash-heading" aria-hidden>
              {g.heading}
            </div>
            {g.rows.map(row)}
          </div>
        ) : (
          g.rows.map(row)
        ),
      )}
    </div>
  );
}

/** The rows for a slash query: grouped with headings for an empty query, best matches first otherwise. */
export function slashEntries(editor: AnyEditor, m: ReturnType<typeof useT>, query: string, nested = false): MenuEntry[] {
  const groups = slashItems(m, readSlashUse(), nested);
  const items = filterSlash(groups, query);
  const titles = new Map(groups.map((g) => [g.key, g.title]));
  let group: string | null = null;
  return items.map((item) => {
    const heading = !query.trim() && item.group !== group ? titles.get(item.group) : undefined;
    group = item.group;
    return {
      id: `${item.group}:${item.key}`,
      title: item.title,
      subtitle: item.subtitle,
      heading,
      icon: <SlashIcon item={item} />,
      run: () => {
        recordSlashUse(item.key);
        item.run(editor);
      },
    };
  });
}

/** "/" anywhere but inside a table cell (BlockNote's own rule). `nested`: a button's template editor (no sub-pages, databases, columns or buttons). */
export function SlashMenu({ nested = false }: { nested?: boolean } = {}) {
  const editor = useBlockNoteEditor() as unknown as AnyEditor;
  const m = useT();
  const getItems = useMemo(() => async (query: string) => slashEntries(editor, m, query, nested), [editor, m, nested]);
  const Menu = useMemo(
    () =>
      function SlashList(props: SuggestionMenuProps<MenuEntry>) {
        return <SuggestionList {...props} label={m.editor.slash.label} empty={m.editor.slash.noResults} />;
      },
    [m],
  );
  return (
    <SuggestionMenuController
      triggerCharacter="/"
      shouldOpen={(tr) => !tr.selection.$from.parent.type.isInGroup('tableContent')}
      getItems={getItems}
      suggestionMenuComponent={Menu}
      onItemClick={(item: MenuEntry) => item.run()}
      floatingUIOptions={SUGGESTION_LAYER}
    />
  );
}
