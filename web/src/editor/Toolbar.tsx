import { TableCellMergeButton, useBlockNoteEditor, useComponentsContext, useEditorState } from '@blocknote/react';
import { AlignCenter, AlignLeft, AlignRight, Bold, ChevronDown, Code, Captions, Download, Italic, Link, MessageSquare, Radical, Replace, SmilePlus, Strikethrough, TextQuote, Underline } from 'lucide-react';
import { selectionInOneBlock } from '../comments/anchors';
import { useT } from '../i18n';
import { editorHost, turnIntoKeyOf, type AnyEditor } from './actions';
import { turnIntoTitle } from './BlockMenu';
import { downloadFile, MEDIA_TYPES, openFilePanel } from './blocks/media';
import { mediaSrc } from './media-url';
import { currentPlatform, shortcutLabel } from './shortcuts';

// The toolbar over a text selection (parity 2.7 "Seçim araç çubuğu"): Dönüştür, Bağlantı (⌘K),
// Kalın (⌘B), İtalik (⌘I), Altı çizili (⌘U), Üstü çizili (⌘⇧S), Kod (⌘E), Denklem (⌘⇧E) and
// Renk (A), whose menu lists the last used colour first; ⌘⇧H applies it again. Over selected
// table cells BlockNote's merge button stays. The menus of
// Dönüştür, Bağlantı and Renk are drawn by PageEditor (EditorPopups.tsx), so they stay open when
// the toolbar hides as focus leaves the text. Plan 6 Task 4 adds "Yorum" (⌘⇧M) and "Tepki ekle"
// for a reader who may comment, only while the selection is inside one block (parity "tek blok
// içinde"); a reader who may comment but not edit gets a toolbar of those two alone.
// Over a selected file block (image, video, audio, file, PDF) it shows that block's buttons
// instead (Task 9): Başlık, Değiştir, İndir, and for an image Sola hizala / Ortala / Sağa hizala,
// Alternatif metin and Bağlantı ekle; and "Yorum" on the block (Plan 6 Task 4).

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
        media: blocks.length === 1 && first && MEDIA_TYPES.has(first.type) ? first.type : null,
        url: first && typeof first.props.url === 'string' ? first.props.url : '',
        name: first && typeof first.props.name === 'string' ? first.props.name : '',
        align: first && typeof first.props.textAlignment === 'string' ? first.props.textAlignment : 'left',
        alt: first && typeof first.props.alt === 'string' ? first.props.alt : '',
        mediaLink: first && typeof first.props.link === 'string' ? first.props.link : '',
        oneBlock: selectionInOneBlock(e.prosemirrorState.selection),
      };
    },
  });
  const host = editorHost(editor);
  const comments = host?.comments?.can() ? host.comments : null;
  const ids = state.ids.split(' ').filter(Boolean);
  // "Yorum" and "Tepki ekle" on text selected inside one block.
  const commentButtons = comments && state.oneBlock && (
    <>
      <Components.FormattingToolbar.Button
        className="bn-button ern-toolbar-comment"
        label={m.comments.comment}
        mainTooltip={m.comments.comment}
        secondaryTooltip={shortcutLabel(platform, { mod: true, shift: true, key: 'M' })}
        icon={<MessageSquare size={16} />}
        onClick={() => comments.onSelection()}
      >
        <span className="ern-toolbar-comment-label">{m.comments.comment}</span>
      </Components.FormattingToolbar.Button>
      <Components.FormattingToolbar.Button className="bn-button" label={m.comments.addReaction} mainTooltip={m.comments.addReaction} icon={<SmilePlus size={16} />} onClick={(e) => comments.react(rectOf(e))} />
    </>
  );
  if (!editor.isEditable) {
    // Reading with the comment right: the comment buttons alone (a media block: "Yorum" on it).
    if (!comments) return null;
    if (state.media) {
      return (
        <Components.FormattingToolbar.Root className="bn-toolbar bn-formatting-toolbar ern-toolbar" aria-label={t.label}>
          <Components.FormattingToolbar.Button className="bn-button" label={m.comments.comment} mainTooltip={m.comments.comment} icon={<MessageSquare size={16} />} onClick={() => comments.onBlock(ids[0]!)} />
        </Components.FormattingToolbar.Root>
      );
    }
    if (!commentButtons) return null;
    return (
      <Components.FormattingToolbar.Root className="bn-toolbar bn-formatting-toolbar ern-toolbar" aria-label={t.label}>
        {commentButtons}
      </Components.FormattingToolbar.Root>
    );
  }
  if (state.media) return <MediaToolbar state={state as MediaState} id={ids[0]!} />;

  return (
    <Components.FormattingToolbar.Root className="bn-toolbar bn-formatting-toolbar ern-toolbar" aria-label={t.label}>
      {commentButtons}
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

type MediaState = { media: string; url: string; name: string; align: string; alt: string; mediaLink: string };

const ALIGN = [
  { value: 'left', icon: AlignLeft, key: 'alignLeft' },
  { value: 'center', icon: AlignCenter, key: 'alignCenter' },
  { value: 'right', icon: AlignRight, key: 'alignRight' },
] as const;

/** The toolbar over a selected file block. */
function MediaToolbar({ state, id }: { state: MediaState; id: string }) {
  const editor = useBlockNoteEditor() as unknown as AnyEditor;
  const Components = useComponentsContext()!;
  const m = useT();
  const t = m.editor.media;
  const host = editorHost(editor);
  const comments = host?.comments?.can() ? host.comments : null;
  const image = state.media === 'image';
  const url = mediaSrc(state.url);
  const text = (prop: 'caption' | 'alt' | 'link') => (e: { currentTarget: EventTarget | null }) => host?.openToolbarMenu({ kind: 'mediaText', prop, blockId: id, anchor: rectOf(e) });
  return (
    <Components.FormattingToolbar.Root className="bn-toolbar bn-formatting-toolbar ern-toolbar" aria-label={m.editor.toolbar.label}>
      {image &&
        ALIGN.map(({ value, icon: Icon, key }) => (
          <Components.FormattingToolbar.Button
            key={value}
            className="bn-button"
            label={t[key]}
            mainTooltip={t[key]}
            icon={<Icon size={16} />}
            isSelected={state.align === value}
            onClick={() => editor.updateBlock(id, { props: { textAlignment: value } } as never)}
          />
        ))}
      <Components.FormattingToolbar.Button className="bn-button" label={t.caption} mainTooltip={t.caption} icon={<Captions size={16} />} onClick={text('caption')} />
      {image && <Components.FormattingToolbar.Button className="bn-button" label={t.altText} mainTooltip={t.altText} icon={<TextQuote size={16} />} isSelected={!!state.alt} onClick={text('alt')} />}
      {image && <Components.FormattingToolbar.Button className="bn-button" label={t.addLink} mainTooltip={t.addLink} icon={<Link size={16} />} isSelected={!!state.mediaLink} onClick={text('link')} />}
      <Components.FormattingToolbar.Button className="bn-button" label={t.replace} mainTooltip={t.replace} icon={<Replace size={16} />} onClick={() => openFilePanel(editor, id)} />
      {url && <Components.FormattingToolbar.Button className="bn-button" label={t.download} mainTooltip={t.download} icon={<Download size={16} />} onClick={() => downloadFile(url, state.name)} />}
      {comments && <Components.FormattingToolbar.Button className="bn-button" label={m.comments.comment} mainTooltip={m.comments.comment} icon={<MessageSquare size={16} />} onClick={() => comments.onBlock(id)} />}
    </Components.FormattingToolbar.Root>
  );
}
