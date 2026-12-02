// @vitest-environment jsdom
// What a click on a button block does (web/src/editor/button-insert.ts), on the real editor schema
// mounted in jsdom: a copy of the template goes in next to the button with new ids, the newest copy
// nearest to it; files of another page are copied under this page, those of this page are kept.
import './jsdom-editor-env';
import { BlockNoteEditor } from '@blocknote/core';
import { buttonTemplate, fileRefs, type Block } from '@ernation/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ copyFile: vi.fn() }));
vi.mock('../src/api', () => ({ api }));
vi.mock('../src/ui/toast', () => ({ toast: vi.fn() }));
const files = await import('../src/page/file-copies');
const carry = vi.spyOn(files, 'carryFiles');
const { insertButtonBlocks } = await import('../src/editor/button-insert');
const { editorSchema } = await import('../src/editor/schema');

const HERE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const F_HERE = '33333333-3333-4333-8333-333333333333';
const F_OTHER = '44444444-4444-4444-8444-444444444444';
const F_COPY = '55555555-5555-4555-8555-555555555555';

const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' } as const;
const text = (id: string, t: string, children: Block[] = []): Block => ({ id, type: 'paragraph', props: { ...COLORS }, content: [{ type: 'text', text: t, styles: {} }], children });
const image = (id: string, url: string): Block => ({
  id,
  type: 'image',
  props: { backgroundColor: 'default', url, name: 'a.png', caption: '', textAlignment: 'left', showPreview: true, previewWidth: 0, alt: '', link: '' },
  children: [],
});
const button = (template: Block[], position = 'below', id = 'btn'): Block => ({
  id,
  type: 'button',
  props: { name: 'Toplantı notu', icon: '📝', position, blocks: JSON.stringify(template) },
  children: [],
});

/** Editors mounted by a test: destroyed after it, so no ProseMirror timer (DOMObserver's flush) outlives jsdom. */
const mounted: { editor: BlockNoteEditor<any, any, any>; host: HTMLElement }[] = [];

function editorWith(blocks: Block[]) {
  const editor = BlockNoteEditor.create({ schema: editorSchema });
  const host = document.body.appendChild(document.createElement('div'));
  editor.mount(host);
  mounted.push({ editor, host });
  editor.replaceBlocks(editor.document, blocks as never);
  return editor;
}
const label = (b: { type: string; content?: unknown; props: unknown }) =>
  (b.content as { text?: string }[] | undefined)?.[0]?.text ?? (b.props as { name?: string }).name ?? '';
const types = (editor: ReturnType<typeof editorWith>) => editor.document.map((b) => `${b.type}:${label(b)}`);

beforeEach(() => {
  api.copyFile.mockReset();
  carry.mockClear();
});

afterEach(() => {
  // Unmount and destroy: the view's destroy stops its DOM observer and clears its pending flush.
  for (const { editor, host } of mounted.splice(0)) {
    editor.unmount();
    editor._tiptapEditor.destroy();
    host.remove();
  }
});

describe('insertButtonBlocks', () => {
  it('a click inserts a copy after the button with new ids; a second click inserts another copy nearest the button', async () => {
    const template = [text('t1', 'Gündem', [text('t1c', 'iç')]), text('t2', 'Karar')];
    const editor = editorWith([text('a', 'önce'), button(template), text('z', 'sonra')]);
    await insertButtonBlocks(editor as never, 'btn', HERE);
    const ids = () => editor.document.map((b) => b.id);
    expect(types(editor)).toEqual(['paragraph:önce', 'button:Toplantı notu', 'paragraph:Gündem', 'paragraph:Karar', 'paragraph:sonra']);
    expect(ids()).not.toContain('t1');
    expect(ids()).not.toContain('t2');
    expect(editor.document[2]!.children[0]!.id).not.toBe('t1c');
    const first = ids().slice(2, 4);
    await insertButtonBlocks(editor as never, 'btn', HERE);
    expect(types(editor)).toEqual(['paragraph:önce', 'button:Toplantı notu', 'paragraph:Gündem', 'paragraph:Karar', 'paragraph:Gündem', 'paragraph:Karar', 'paragraph:sonra']);
    // The newest copy is the one next to the button; no id repeats.
    expect(ids().slice(4, 6)).toEqual(first);
    expect(new Set(ids()).size).toBe(ids().length);
    // The template itself is untouched.
    expect(buttonTemplate(editor.getBlock('btn') as never).map((b) => b.id)).toEqual(['t1', 't2']);
  });

  it('position above inserts before the button, the newest copy nearest to it', async () => {
    const editor = editorWith([text('a', 'önce'), button([text('t1', 'Not')], 'above'), text('z', 'sonra')]);
    await insertButtonBlocks(editor as never, 'btn', HERE);
    await insertButtonBlocks(editor as never, 'btn', HERE);
    expect(types(editor)).toEqual(['paragraph:önce', 'paragraph:Not', 'paragraph:Not', 'button:Toplantı notu', 'paragraph:sonra']);
    const newest = editor.document[2]!.id;
    await insertButtonBlocks(editor as never, 'btn', HERE);
    expect(editor.document[3]!.id).not.toBe(newest);
    expect(editor.document.slice(1, 4).map((b) => b.type)).toEqual(['paragraph', 'paragraph', 'paragraph']);
  });

  it('a template image of this page keeps its URL; one of another page is copied (carryFiles called with it only)', async () => {
    api.copyFile.mockResolvedValue(`/api/files/${HERE}/${F_COPY}`);
    const mine = `/api/files/${HERE}/${F_HERE}`;
    const theirs = `/api/files/${OTHER}/${F_OTHER}`;
    const editor = editorWith([button([image('i1', mine), image('i2', theirs)])]);
    await insertButtonBlocks(editor as never, 'btn', HERE);
    expect(api.copyFile).toHaveBeenCalledTimes(1);
    expect(api.copyFile).toHaveBeenCalledWith(theirs, HERE);
    const urls = editor.document.filter((b) => b.type === 'image').map((b) => (b.props as { url: string }).url);
    expect(urls).toEqual([mine, `/api/files/${HERE}/${F_COPY}`]);
    // The template keeps the original addresses.
    expect(fileRefs(buttonTemplate(editor.getBlock('btn') as never))).toEqual([mine, theirs]);
  });

  it('a template with only this page’s files copies nothing and does not call carryFiles', async () => {
    const editor = editorWith([button([image('i1', `/api/files/${HERE}/${F_HERE}`)])]);
    await insertButtonBlocks(editor as never, 'btn', HERE);
    expect(api.copyFile).not.toHaveBeenCalled();
    expect(carry).not.toHaveBeenCalled();
    expect(editor.document.map((b) => b.type)).toEqual(['button', 'image']);
  });

  it('a failed file copy keeps the old URL', async () => {
    api.copyFile.mockRejectedValue(new Error('boom'));
    const theirs = `/api/files/${OTHER}/${F_OTHER}`;
    const editor = editorWith([button([image('i2', theirs)])]);
    await insertButtonBlocks(editor as never, 'btn', HERE);
    expect((editor.document[1]!.props as { url: string }).url).toBe(theirs);
  });

  it('an empty template inserts nothing', async () => {
    const editor = editorWith([text('a', 'önce'), button([]), text('z', 'sonra')]);
    await insertButtonBlocks(editor as never, 'btn', HERE);
    expect(editor.document.map((b) => b.type)).toEqual(['paragraph', 'button', 'paragraph']);
    const bad: Block = { ...button([]), props: { name: 'x', icon: '', position: 'below', blocks: '{bozuk' } };
    const other = editorWith([bad]);
    await insertButtonBlocks(other as never, 'btn', HERE);
    expect(other.document).toHaveLength(1);
  });

  it('carryFiles receives the addresses fileRefs lists for the copy', async () => {
    api.copyFile.mockResolvedValue(`/api/files/${HERE}/${F_COPY}`);
    const theirs = `/api/files/${OTHER}/${F_OTHER}`;
    const editor = editorWith([button([text('t', 'Not', [image('deep', theirs)])])]);
    await insertButtonBlocks(editor as never, 'btn', HERE);
    expect(carry).toHaveBeenCalledTimes(1);
    const [blocks, page] = carry.mock.calls[0]!;
    expect(page).toBe(HERE);
    expect(fileRefs(blocks as Block[])).toEqual([theirs]);
    expect(api.copyFile).toHaveBeenCalledWith(theirs, HERE);
  });

  it('a template a client wrote into Yjs with a sub-page or a database inserts nothing (F13)', async () => {
    const sub: Block = { id: 's', type: 'subpage', props: { pageId: OTHER, label: 'Alt' }, children: [] };
    const editor = editorWith([button([text('t', 'Not'), sub])]);
    await insertButtonBlocks(editor as never, 'btn', HERE);
    expect(editor.document.map((b) => b.type)).toEqual(['button']);
  });

  it('does nothing for a block that is not a button, or one deleted meanwhile', async () => {
    const editor = editorWith([text('a', 'önce')]);
    await insertButtonBlocks(editor as never, 'a', HERE);
    await insertButtonBlocks(editor as never, 'yok', HERE);
    expect(editor.document).toHaveLength(1);
  });
});
