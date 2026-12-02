import type { BlockNoteEditor } from '@blocknote/core';
import { BlockNoteView, components as mantineComponents } from '@blocknote/mantine';
import { FormattingToolbar, FormattingToolbarController, getFormattingToolbarItems } from '@blocknote/react';
import { Paperclip } from 'lucide-react';
import { forwardRef, useEffect, useRef, useState, type ComponentProps, type ComponentType, type FocusEvent, type Ref } from 'react';
import { useT } from '../i18n';
import { useResolvedTheme } from '../theme';
import { toast } from '../ui/toast';
import { useEditorPage } from '../editor/blocks/page-ref';
import { MentionMenus } from '../editor/mention-menus';
import { FLOATING_LAYER } from '../editor/SlashMenu';
import { uploadFile } from '../editor/uploads';

// The comment editors' body (Plan 6 Task 4): BlockNote's composer, reply box and comment edit all
// draw `Comments.Editor` from the components context; this one is Mantine's with what comments
// add here: the "@" menu (people and pages, mention-menus.tsx) and attachments. A file pasted or
// dropped into a comment, or chosen with "Dosya ekle", uploads with `for=comment` under the
// commented page (the comment level may) and goes in as an image or a file block.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyEditor = BlockNoteEditor<any, any, any>;

/** BlockNote's comment toolbar: the formatting buttons without nesting (its own comment editor's). */
function CommentToolbar() {
  const items = getFormattingToolbarItems([]).filter((i) => i.key !== 'nestBlockButton' && i.key !== 'unnestBlockButton');
  return <FormattingToolbar blockTypeSelectItems={[]}>{items}</FormattingToolbar>;
}

/** Inserts an uploaded attachment after the comment's last block (in place of an empty last line). */
function insertAttachment(editor: AnyEditor, url: string, file: File) {
  const block = { type: file.type.startsWith('image/') ? 'image' : 'file', props: { url, name: file.name } };
  const doc = editor.document as { id: string; content?: unknown }[];
  const last = doc[doc.length - 1];
  if (!last) return;
  if (Array.isArray(last.content) && last.content.length === 0) editor.updateBlock(last.id, block as never);
  else editor.insertBlocks([block] as never, last.id, 'after');
}

function AttachButton({ editor, pageId }: { editor: AnyEditor; pageId: string }) {
  const m = useT();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      insertAttachment(editor, await uploadFile(pageId, file, { forComment: true }), file);
    } catch (e) {
      toast((e as Error).message || m.unexpected);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };
  const label = busy ? m.comments.uploading : m.comments.attach;
  return (
    <>
      <button type="button" className="icon-button ern-comment-attach" aria-label={label} title={label} disabled={busy} onClick={() => input.current?.click()} data-testid="comment-attach">
        <Paperclip size={16} aria-hidden />
      </button>
      <input ref={input} type="file" hidden onChange={(e) => void pick(e.target.files?.[0])} data-testid="comment-attach-input" />
    </>
  );
}

export function CommentBodyEditor(props: { className?: string; autoFocus?: boolean; onFocus?: (e: FocusEvent) => void; onBlur?: (e: FocusEvent) => void; editor: AnyEditor; editable: boolean }) {
  const { editor, editable } = props;
  const pageId = useEditorPage();
  const theme = useResolvedTheme();
  // BlockNote makes the comment editors itself (with no upload hook): pasted and dropped files upload as the comment's.
  useEffect(() => {
    if (!pageId) return;
    const target = editor as AnyEditor & { uploadFile?: (file: File, blockId?: string) => Promise<string> };
    const before = target.uploadFile;
    target.uploadFile = (file: File) =>
      uploadFile(pageId, file, { forComment: true }).catch((e: unknown) => {
        toast((e as Error).message);
        throw e;
      });
    return () => {
      target.uploadFile = before;
    };
  }, [editor, pageId]);
  return (
    <div className="ern-comment-editor" data-testid="comment-editor">
      <BlockNoteView
        autoFocus={props.autoFocus}
        className={props.className}
        editor={editor}
        editable={editable}
        theme={theme}
        onFocus={props.onFocus}
        onBlur={props.onBlur}
        sideMenu={false}
        slashMenu={false}
        tableHandles={false}
        filePanel={false}
        formattingToolbar={false}
        emojiPicker={false}
      >
        <FormattingToolbarController formattingToolbar={CommentToolbar} floatingUIOptions={FLOATING_LAYER} />
        {editable && <MentionMenus comment />}
      </BlockNoteView>
      {editable && pageId && <AttachButton editor={editor} pageId={pageId} />}
    </div>
  );
}

type ToolbarButtonProps = ComponentProps<typeof mantineComponents.Generic.Toolbar.Button>;
// Mantine's button forwards its ref (BlockNote's menus anchor on it).
const MantineToolbarButton = mantineComponents.Generic.Toolbar.Button as unknown as ComponentType<Record<string, unknown> & { ref?: Ref<HTMLButtonElement> }>;

/**
 * BlockNote's comment actions (Tepki ekle, Çöz, Diğer işlemler, …) are icon buttons with a tooltip
 * and no accessible name: the tooltip's text becomes the button's name.
 */
const NamedToolbarButton = forwardRef<HTMLButtonElement, ToolbarButtonProps>(function NamedToolbarButton(props, ref) {
  const name = props.label ?? (typeof props.mainTooltip === 'string' ? props.mainTooltip : undefined);
  return <MantineToolbarButton {...props} label={name} ref={ref} />;
});

/** The components of BlockNote's comment UI: Mantine's, with our comment editor body and named action buttons. */
export const commentComponents = {
  ...mantineComponents,
  Generic: { ...mantineComponents.Generic, Toolbar: { ...mantineComponents.Generic.Toolbar, Button: NamedToolbarButton as typeof mantineComponents.Generic.Toolbar.Button } },
  Comments: { ...mantineComponents.Comments, Editor: CommentBodyEditor },
} as typeof mantineComponents;
