import { BlockNoteSchema } from '@blocknote/core';
import { BlockNoteView } from '@blocknote/mantine';
import { EmojiPickerController, FormattingToolbarController, LinkToolbarController, useCreateBlockNote } from '@blocknote/react';
import { buttonTemplate, MAX_BUTTON_BLOCKS_BYTES, MAX_DEPTH, structureProblem, type Block } from '@ernation/shared';
import { Smile } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { IconPicker } from '../../page/IconPicker';
import { useResolvedTheme } from '../../theme';
import { Popover } from '../../ui/Popover';
import type { AnyEditor } from '../actions';
import { MediaPanel } from '../MediaPanel';
import { listMarkers } from '../list-markers';
import { markdownShortcuts } from '../markdown-rules';
import { FLOATING_LAYER, SlashMenu, SUGGESTION_LAYER } from '../SlashMenu';
import { uploadFile } from '../uploads';

// The settings of a button block (Plan 6 Task 11), a popover 420 px wide under the button: its
// name, its icon, the one action ("Blok ekle"), where the blocks go ("Nereye") and the blocks
// themselves ("Eklenecek bloklar"), edited in a nested BlockNote editor. The nested editor is not
// bound to Yjs: it starts from the button's template and its blocks reach the page only when the
// popover closes ("Bitti", Escape, a press outside), in one `updateBlock` (one Yjs transaction;
// two people editing one button: the last save wins). Closing with nothing changed writes nothing.

const MAX_NAME = 200;
/** What a template cannot hold (F13): their ids and links would be copied with the blocks. */
const LEFT_OUT = ['button', 'subpage', 'database', 'columnList', 'column'] as const;

/** The page editor's schema (read from the editor, which keeps this module free of schema.ts: the schema imports the button block) without the blocks a template cannot hold. */
function templateSchema(host: AnyEditor) {
  const schema = host.schema as unknown as { blockSpecs: Record<string, unknown>; inlineContentSpecs: never; styleSpecs: never };
  const specs: Record<string, unknown> = { ...schema.blockSpecs };
  for (const type of LEFT_OUT) delete specs[type];
  return BlockNoteSchema.create({ blockSpecs: specs as never, inlineContentSpecs: schema.inlineContentSpecs, styleSpecs: schema.styleSpecs }) as unknown as AnyEditor['schema'];
}

/** The blocks without the empty paragraphs BlockNote keeps at the end of a document. */
function trimEnd(blocks: Block[]): Block[] {
  const out = [...blocks];
  while (out.length > 0) {
    const last = out[out.length - 1]!;
    if (last.type !== 'paragraph' || last.children.length > 0 || (Array.isArray(last.content) && last.content.length > 0)) break;
    out.pop();
  }
  return out;
}

/** The nesting level of block `id` in `blocks` (top level = 1), or null when it is not found. */
function levelOf(blocks: Block[], id: string, level = 1): number | null {
  for (const b of blocks) {
    if (b.id === id) return level;
    const found = levelOf(b.children, id, level + 1);
    if (found !== null) return found;
  }
  return null;
}

export function ButtonSettings({ editor, block, pageId, anchor, onClose }: { editor: AnyEditor; block: Block; pageId: string; anchor: HTMLElement; onClose: () => void }) {
  const m = useT();
  const t = m.editor.button;
  const theme = useResolvedTheme();
  // What the button was when the settings opened: "unchanged?" is judged against this, never against the
  // live block, so a collaborator's save meanwhile is not written over by a close that changed nothing (I1).
  const seen = useRef(block.props);
  const [name, setName] = useState(String(seen.current.name ?? ''));
  const [icon, setIcon] = useState(String(seen.current.icon ?? ''));
  const [position, setPosition] = useState<'below' | 'above'>(seen.current.position === 'above' ? 'above' : 'below');
  const [picker, setPicker] = useState<HTMLElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const blocksChanged = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);

  const schema = useMemo(() => templateSchema(editor), []); // eslint-disable-line react-hooks/exhaustive-deps
  const initial = useMemo(() => buttonTemplate({ props: seen.current }), []); // eslint-disable-line react-hooks/exhaustive-deps
  const nested = useCreateBlockNote(
    {
      schema,
      // The page editor's own dictionary: the same texts in the same language.
      dictionary: editor.dictionary,
      animations: false,
      tables: { splitCells: true, cellBackgroundColor: true, cellTextColor: true, headers: true },
      extensions: [listMarkers, ...markdownShortcuts],
      // Files go under the host page, like the page's own.
      uploadFile: (file: File) => uploadFile(pageId, file),
      ...(initial.length > 0 ? { initialContent: initial as never } : {}),
      domAttributes: { editor: { 'aria-label': t.blocks, 'data-testid': 'button-blocks-editor' } },
    },
    [],
  );
  useEffect(() => nested.onChange(() => void (blocksChanged.current = true)), [nested]);
  useEffect(() => {
    // Not scrolling: the popover is placed a moment after it opens.
    nameInput.current?.focus({ preventScroll: true });
    nameInput.current?.select();
  }, []);

  const unchanged = () =>
    !blocksChanged.current && name === String(seen.current.name ?? '') && icon === String(seen.current.icon ?? '') && position === (seen.current.position === 'above' ? 'above' : 'below');

  /** Writes the settings (one update) and closes; a template the room would refuse keeps the popover open. */
  const save = () => {
    if (unchanged() || !editor.getBlock(block.id)) return onClose();
    const live = editor.getBlock(block.id) as unknown as Block;
    const blocks = blocksChanged.current ? JSON.stringify(trimEnd(nested.document as unknown as Block[])) : String(live.props.blocks ?? '[]');
    const props = { name: name.trim() === '' ? t.newName : name, icon, position, blocks };
    // Checked where the button sits: a template must fit under the page's depth limit there.
    const level = levelOf(editor.document as unknown as Block[], block.id) ?? 1;
    const refused =
      new TextEncoder().encode(blocks).length > MAX_BUTTON_BLOCKS_BYTES || structureProblem([{ ...live, props: { ...live.props, ...props } }], MAX_DEPTH - level + 1) !== null;
    if (refused) return setError(t.invalidBlocks);
    editor.updateBlock(block.id, { props } as never);
    onClose();
  };

  return (
    <Popover anchor={anchor} onClose={save} width={420} label={t.settings} className="ern-button-settings">
      <div className="ern-button-settings-body" data-testid="button-settings">
        <div className="field">
          <label className="field-label" htmlFor={`btn-name-${block.id}`}>
            {t.name}
          </label>
          <div className="ern-button-name-row">
            <button
              type="button"
              className="ern-button-icon-pick"
              aria-label={t.icon}
              aria-haspopup="dialog"
              data-testid="button-icon"
              onClick={(e) => setPicker(picker ? null : e.currentTarget)}
            >
              {icon || <Smile size={18} aria-hidden />}
            </button>
            <input
              ref={nameInput}
              id={`btn-name-${block.id}`}
              className="text-input"
              value={name}
              maxLength={MAX_NAME}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  save();
                }
              }}
            />
          </div>
        </div>
        <div className="field">
          <span className="field-label">{t.action}</span>
          <span className="ern-button-action">{t.actionInsert}</span>
        </div>
        <fieldset className="field ern-button-where">
          <legend className="field-label">{t.where}</legend>
          {(['below', 'above'] as const).map((p) => (
            <label key={p} className="ern-button-radio">
              <input type="radio" name={`btn-where-${block.id}`} checked={position === p} onChange={() => setPosition(p)} />
              <span>{p === 'below' ? t.below : t.above}</span>
            </label>
          ))}
        </fieldset>
        <div className="field">
          <span className="field-label">{t.blocks}</span>
          <div className="ern-button-editor-frame">
            <BlockNoteView
              editor={nested}
              theme={theme}
              className="ern-editor ern-button-editor"
              slashMenu={false}
              sideMenu={false}
              formattingToolbar={false}
              linkToolbar={false}
              emojiPicker={false}
              filePanel={false}
            >
              <SlashMenu nested />
              <EmojiPickerController triggerCharacter=":" floatingUIOptions={SUGGESTION_LAYER} />
              <FormattingToolbarController floatingUIOptions={FLOATING_LAYER} />
              <LinkToolbarController floatingUIOptions={FLOATING_LAYER} />
            </BlockNoteView>
            <MediaPanel editor={nested as unknown as AnyEditor} />
          </div>
        </div>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="ern-button-foot">
          <button type="button" className="ern-source-done" onClick={save} data-testid="button-done">
            {t.done}
          </button>
        </div>
      </div>
      {picker && (
        <IconPicker
          anchor={picker}
          hasIcon={icon !== ''}
          onClose={() => setPicker(null)}
          onPick={(emoji) => setIcon(emoji ?? '')}
        />
      )}
    </Popover>
  );
}
