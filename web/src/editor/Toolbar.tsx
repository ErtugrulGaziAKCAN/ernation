import { TableCellMergeButton, useBlockNoteEditor, useComponentsContext, useEditorState } from '@blocknote/react';
import { Bold, ChevronDown, Code, Italic, Link, Radical, Strikethrough, Underline } from 'lucide-react';
import { useT } from '../i18n';
import { editorHost, turnIntoKeyOf, type AnyEditor } from './actions';
import { turnIntoTitle } from './BlockMenu';
import { currentPlatform, shortcutLabel } from './shortcuts';

// The toolbar over a text selection (parity 2.7 "Seçim araç çubuğu"): Dönüştür, Bağlantı (⌘K),
// Kalın (⌘B), İtalik (⌘I), Altı çizili (⌘U), Üstü çizili (⌘⇧S), Kod (⌘E), Denklem (⌘⇧E) and
// Renk (A), whose menu lists the last used colour first; ⌘⇧H applies it again. Over selected
// table cells BlockNote's merge button stays. The menus of
// Dönüştür, Bağlantı and Renk are drawn by PageEditor (EditorPopups.tsx), so they stay open when
// the toolbar hides as focus leaves the text. Comments join in Plan 6.

const STYLES = [
  { style: 'bold', icon: Bold, key: 'B', shift: false },
  { style: 'italic', icon: Italic, key: 'I', shift: false },
  { style: 'underline', icon: Underline, key: 'U', shift: false },
  { style: 'strike', icon: Strikethrough, key: 'S', shift: true },
  { style: 'code', icon: Code, key: 'E', shift: false },
] as const;

/** The glyph of the colour button (a letter mark, as Notion's "A"). */
const COLOR_GLYPH = 'A';

const rectOf = (e: { currentTarget: EventTarget | null }) => (e.currentTarget as HTMLElement).getBoundingClientRect();

export function Toolbar() {
  const editor = useBlockNoteEditor() as unknown as AnyEditor;
  const Components = useComponentsContext()!;
  const m = useT();
  const t = m.editor.toolbar;
  const platform = currentPlatform();
  const state = useEditorState({
    editor: editor as never,
    selector: ({ editor: ed }) => {
      const e = ed as unknown as AnyEditor;
      const blocks = (e.getSelection()?.blocks ?? [e.getTextCursorPosition().block]) as { id: string; type: string; props: Record<string, unknown>; children: unknown[] }[];
      const first = blocks[0];
      return {
        styles: e.getActiveStyles() as Record<string, unknown>,
        type: first ? turnIntoKeyOf(first) : null,
        ids: blocks.map((b) => b.id).join(' '),
        link: e.getSelectedLinkUrl() ?? '',
      };
    },
  });
  if (!editor.isEditable) return null;
  const host = editorHost(editor);
  const ids = state.ids.split(' ').filter(Boolean);

  return (
    <Components.FormattingToolbar.Root className="bn-toolbar bn-formatting-toolbar ern-toolbar" aria-label={t.label}>
      {/* Selected table cells: BlockNote's "Hücreleri birleştir" (shown only for a mergeable selection). */}
      <TableCellMergeButton />
      {state.type && (
        <Components.FormattingToolbar.Button
          className="bn-button ern-toolbar-turn"
          label={t.turnInto}
          mainTooltip={t.turnInto}
          onClick={(e) => host?.openToolbarMenu({ kind: 'turnInto', anchor: rectOf(e), blockIds: ids })}
        >
          <span className="ern-toolbar-turn-label">{turnIntoTitle(m, state.type)}</span>
          <ChevronDown size={14} aria-hidden />
        </Components.FormattingToolbar.Button>
      )}
      <Components.FormattingToolbar.Button
        className="bn-button"
        label={t.link}
        mainTooltip={t.link}
        secondaryTooltip={shortcutLabel(platform, { mod: true, key: 'K' })}
        icon={<Link size={16} />}
        isSelected={!!state.link}
        onClick={(e) => host?.openToolbarMenu({ kind: 'link', anchor: rectOf(e) })}
      />
      {STYLES.map(({ style, icon: Icon, key, shift }) => (
        <Components.FormattingToolbar.Button
          key={style}
          className="bn-button"
          label={t[style]}
          mainTooltip={t[style]}
          secondaryTooltip={shortcutLabel(platform, { mod: true, shift, key })}
          icon={<Icon size={16} />}
          isSelected={!!state.styles[style]}
          onClick={() => {
            editor.focus();
            editor.toggleStyles({ [style]: true } as never);
          }}
        />
      ))}
      <Components.FormattingToolbar.Button
        className="bn-button"
        label={t.equation}
        mainTooltip={t.equation}
        secondaryTooltip={shortcutLabel(platform, { mod: true, shift: true, key: 'E' })}
        icon={<Radical size={16} />}
        onClick={() => {
          const latex = editor.getSelectedText();
          editor.focus();
          editor.insertInlineContent([{ type: 'inlineEquation', props: { latex } }] as never);
        }}
      />
      <Components.FormattingToolbar.Button
        className="bn-button ern-toolbar-color"
        label={t.color}
        mainTooltip={t.color}
        onClick={(e) => host?.openToolbarMenu({ kind: 'color', anchor: rectOf(e) })}
      >
        <span
          className="ern-toolbar-color-glyph"
          data-text-color={typeof state.styles.textColor === 'string' ? state.styles.textColor : 'default'}
          data-background-color={typeof state.styles.backgroundColor === 'string' ? state.styles.backgroundColor : 'default'}
          aria-hidden
        >
          {COLOR_GLYPH}
        </span>
        <ChevronDown size={14} aria-hidden />
      </Components.FormattingToolbar.Button>
    </Components.FormattingToolbar.Root>
  );
}
