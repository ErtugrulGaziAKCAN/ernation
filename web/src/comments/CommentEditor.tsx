import type { BlockNoteEditor } from '@blocknote/core';
import { BlockNoteView, components as mantineComponents } from '@blocknote/mantine';
import { FormattingToolbar, FormattingToolbarController, getFormattingToolbarItems } from '@blocknote/react';
import { PopoverTarget } from '@mantine/core';
import { Paperclip } from 'lucide-react';
import {
  cloneElement,
  forwardRef,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type FocusEvent,
  type ReactElement,
  type Ref,
} from 'react';
import { useT } from '../i18n';
import { useResolvedTheme } from '../theme';
import { toast } from '../ui/toast';
import { useEditorPage } from '../editor/blocks/page-ref';
import { MentionMenus } from '../editor/mention-menus';
import { FLOATING_LAYER } from '../editor/SlashMenu';
import { uploadFile } from '../editor/uploads';
import { useIsPhone } from '../ui/viewport';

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

/** The attributes TipTap had for a comment editor's body before it was named (a function or an object). */
const baseAttributes = new WeakMap<object, unknown>();

/**
 * Names a comment editor's body: TipTap gives it role="textbox", which needs a name. A box one
 * writes in is named as its empty text reads ("Yorum ekle", "Yanıtla", "Yorumu düzenle"), a
 * comment that only shows is "Yorum". BlockNote makes these editors itself, so the name goes in
 * through TipTap's options (kept on a later mount and on an editable switch).
 */
function useCommentEditorName(editor: AnyEditor, editable: boolean) {
  const m = useT();
  useEffect(() => {
    const placeholder = (editor.dictionary.placeholders as { emptyDocument?: string }).emptyDocument;
    const label = (editable && placeholder ? placeholder : m.comments.comment).replace(/(…|\.\.\.)$/, '').trim();
    const tiptap = editor._tiptapEditor;
    const props = tiptap.options.editorProps ?? {};
    if (!baseAttributes.has(tiptap)) baseAttributes.set(tiptap, props.attributes);
    const base = baseAttributes.get(tiptap) as typeof props.attributes;
    const attributes: typeof props.attributes =
      typeof base === 'function' ? (state) => ({ ...base(state), 'aria-label': label }) : { ...base, 'aria-label': label };
    tiptap.setOptions({ editorProps: { ...props, attributes } });
  }, [editor, editable, m]);
}

export function CommentBodyEditor(props: { className?: string; autoFocus?: boolean; onFocus?: (e: FocusEvent) => void; onBlur?: (e: FocusEvent) => void; editor: AnyEditor; editable: boolean }) {
  const { editor, editable } = props;
  const pageId = useEditorPage();
  const theme = useResolvedTheme();
  // On a phone the selection toolbar collides with the native selection callout; a comment box has none (the page body has the keyboard bar).
  const phone = useIsPhone();
  useCommentEditorName(editor, editable);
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
        {!(phone && editable) && <FormattingToolbarController formattingToolbar={CommentToolbar} floatingUIOptions={FLOATING_LAYER} />}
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

type TargetProps = { children: ReactElement<{ ref?: Ref<HTMLElement> }>; 'aria-haspopup'?: string; 'aria-expanded'?: boolean; 'aria-controls'?: string } & Record<string, unknown>;

/**
 * What Mantine's Popover.Target clones in a comment popover's trigger. BlockNote's emoji picker
 * ("Tepki ekle", the reactions' "+") wraps its control in a plain div, and the target's
 * aria-haspopup / aria-expanded / aria-controls on a div with no role are not allowed (they name
 * nothing a reader can press). They go on the button inside instead; the reactions' "+" is a chip
 * (a checkbox), which takes none and keeps its own name. The div keeps the target's id, which
 * names the picker.
 */
const PopoverTargetRelay = forwardRef<HTMLElement, TargetProps>(function PopoverTargetRelay(props, ref) {
  const { children, 'aria-haspopup': haspopup, 'aria-expanded': expanded, 'aria-controls': controls, ...rest } = props;
  const own = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const button = own.current?.querySelector('button');
    if (!button) return;
    const put = (name: string, value: unknown) => (value === undefined ? button.removeAttribute(name) : button.setAttribute(name, String(value)));
    put('aria-haspopup', haspopup);
    put('aria-expanded', expanded);
    put('aria-controls', controls);
  }, [haspopup, expanded, controls]);
  const setRef = (el: HTMLElement | null) => {
    own.current = el;
    if (typeof ref === 'function') ref(el);
    else if (ref) ref.current = el;
  };
  return cloneElement(children as ReactElement<Record<string, unknown>>, { ...rest, ref: setRef });
});

function CommentPopoverTrigger({ children }: { children: ReactElement<{ ref?: Ref<HTMLElement> }> }) {
  return (
    <PopoverTarget>
      <PopoverTargetRelay>{children}</PopoverTargetRelay>
    </PopoverTarget>
  );
}

/** The components of BlockNote's comment UI: Mantine's, with our comment editor body, named action buttons and popover triggers that name no div. */
export const commentComponents = {
  ...mantineComponents,
  Generic: {
    ...mantineComponents.Generic,
    Toolbar: { ...mantineComponents.Generic.Toolbar, Button: NamedToolbarButton as typeof mantineComponents.Generic.Toolbar.Button },
    Popover: { ...mantineComponents.Generic.Popover, Trigger: CommentPopoverTrigger as typeof mantineComponents.Generic.Popover.Trigger },
  },
  Comments: { ...mantineComponents.Comments, Editor: CommentBodyEditor },
} as typeof mantineComponents;
