import { beforeEach, describe, expect, it, vi } from 'vitest';

// The block actions that call the API (Task 7 fix round 1): "/Sayfa" and "Dönüştür › Sayfa"
// make the child page without the room's own subpage block and put theirs in the right place;
// a failed content write trashes the new page; "Taşı" moves a subpage's page and keeps a block a
// collaborator changed meanwhile. The editor is a small stand-in holding top-level blocks.

const api = vi.hoisted(() => ({
  createPage: vi.fn(),
  putContent: vi.fn(),
  trashPage: vi.fn(),
  movePage: vi.fn(),
  copyFile: vi.fn(),
  duplicatePage: vi.fn(),
}));
vi.mock('../src/api', () => ({ api }));
const tree = vi.hoisted(() => ({ byId: new Map<string, { parent_id: string; parent_kind: string }>() }));
vi.mock('../src/shell/tree-store', () => ({ refreshTree: vi.fn(async () => {}), treeModel: () => tree }));
vi.mock('../src/ui/toast', () => ({ toast: vi.fn() }));

const { canMoveBlock, duplicateBlock, insertChildPage, moveBlockBy, moveBlockTo, setEditorHost, turnIntoPage } = await import('../src/editor/actions');
const { toast } = await import('../src/ui/toast');
const { messages } = await import('../src/i18n');

const HERE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const FILE = '33333333-3333-4333-8333-333333333333';
const COPY = '44444444-4444-4444-8444-444444444444';
const DEST = '55555555-5555-4555-8555-555555555555';
const CHILD = '66666666-6666-4666-8666-666666666666';
const image = (id: string, url: string): B => ({ id, type: 'image', props: { url, name: 'a.png' }, children: [] });

type B = { id: string; type: string; props: Record<string, unknown>; content?: unknown; children: B[] };
const para = (id: string, text: string, children: B[] = []): B => ({
  id,
  type: 'paragraph',
  props: {},
  content: text ? [{ type: 'text', text, styles: {} }] : [],
  children,
});

/** A stand-in editor over a list of top-level blocks. */
function fakeEditor(blocks: B[]) {
  let n = 0;
  const editor = {
    document: blocks,
    getBlock: (id: string) => structuredClone(blocks.find((b) => b.id === id)),
    replaceBlocks: (ids: string[], next: Omit<B, 'id' | 'children'>[]) => {
      const i = blocks.findIndex((b) => b.id === ids[0]);
      const made = next.map((b) => ({ children: [], ...b, id: `new-${++n}` }) as B);
      blocks.splice(i, ids.length, ...made);
      return { insertedBlocks: made };
    },
    insertBlocks: (next: Omit<B, 'id' | 'children'>[], ref: string | B, where: 'after' | 'before') => {
      const refId = typeof ref === 'string' ? ref : ref.id;
      const i = blocks.findIndex((b) => b.id === refId) + (where === 'after' ? 1 : 0);
      const made = next.map((b) => ({ content: [], children: [], ...b, props: (b as Partial<B>).props ?? {}, id: `new-${++n}` }) as B);
      blocks.splice(i, 0, ...made);
      return made;
    },
    getNextBlock: (id: string) => blocks[blocks.findIndex((b) => b.id === id) + 1],
    getPrevBlock: (id: string) => blocks[blocks.findIndex((b) => b.id === id) - 1],
    // BlockNote moves the block the caret is in; here, among the top-level blocks.
    moveBlocksUp() {
      const i = blocks.findIndex((b) => b.id === this.cursor);
      if (i > 0) blocks.splice(i - 1, 2, blocks[i]!, blocks[i - 1]!);
    },
    moveBlocksDown() {
      const i = blocks.findIndex((b) => b.id === this.cursor);
      if (i >= 0 && i < blocks.length - 1) blocks.splice(i, 2, blocks[i + 1]!, blocks[i]!);
    },
    schema: { blockSchema: { paragraph: { content: 'inline' }, subpage: { content: 'none' } } },
    cursor: '',
    setTextCursorPosition(id: string) {
      this.cursor = id;
    },
    removeBlocks: (ids: string[]) => {
      for (const id of ids) blocks.splice(blocks.findIndex((b) => b.id === id), 1);
    },
  };
  setEditorHost(editor as never, { pageId: 'parent', openMove: () => {}, openPageLink: () => {}, openLinkedView: () => {}, openBlockMenu: () => {}, openDatePicker: () => {}, openToolbarMenu: () => {}, openPastedUrl: () => {} });
  return editor;
}

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
  vi.mocked(toast).mockReset();
  api.createPage.mockResolvedValue({ id: 'child', title: 'Başlık' });
  api.putContent.mockResolvedValue({ edited_at: 1 });
  api.trashPage.mockResolvedValue({});
  api.movePage.mockResolvedValue({});
  api.copyFile.mockImplementation(async (url: string, page: string) => `/api/files/${page}/${COPY}`);
});

describe('child pages', () => {
  it('"/Sayfa" on a line with text puts the subpage after it and keeps the text and children', async () => {
    const blocks = [para('a', 'Notlar ', [para('c', 'Alt')]), para('z', 'Son')];
    await insertChildPage(fakeEditor(blocks) as never, 'a', { title: '', at: 'line' });
    expect(api.createPage).toHaveBeenCalledWith({ kind: 'page', id: 'parent' }, { title: '', subpage_block: false });
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'subpage', 'paragraph', 'paragraph']);
    expect(blocks[0]).toEqual(para('a', 'Notlar ', [para('c', 'Alt')]));
    // By id only (P5b-R45): the editor draws the child's title from the tree.
    expect(blocks[1]!.props).toEqual({ pageId: 'child' });
  });

  it('"/Sayfa" on an empty line puts the subpage in its place', async () => {
    const blocks = [para('a', ''), para('z', 'Son')];
    await insertChildPage(fakeEditor(blocks) as never, 'a', { title: '', at: 'line' });
    expect(blocks.map((b) => b.type)).toEqual(['subpage', 'paragraph', 'paragraph']);
  });

  it('after "/Sayfa" the caret is on a new empty line, not at the start of the next text (Notion)', async () => {
    const blocks = [para('a', ''), para('z', 'Son')];
    const editor = fakeEditor(blocks);
    await insertChildPage(editor as never, 'a', { title: '', at: 'line' });
    expect(blocks.map((b) => b.type)).toEqual(['subpage', 'paragraph', 'paragraph']);
    expect(blocks[1]!.content).toEqual([]);
    expect(blocks[2]!.id).toBe('z');
    expect(editor.cursor).toBe(blocks[1]!.id);
  });

  it('after "/Sayfa" an empty line already there takes the caret (no second empty line)', async () => {
    const blocks = [para('a', ''), para('e', ''), para('z', 'Son')];
    const editor = fakeEditor(blocks);
    await insertChildPage(editor as never, 'a', { title: '', at: 'line' });
    expect(blocks.map((b) => b.id)).toEqual([blocks[0]!.id, 'e', 'z']);
    expect(editor.cursor).toBe('e');
  });

  it('the caret goes to the line after the new subpage block, a new one at the end of the page', async () => {
    const blocks = [para('a', '')];
    const editor = fakeEditor(blocks);
    await insertChildPage(editor as never, 'a', { title: '', at: 'line' });
    expect(blocks.map((b) => b.type)).toEqual(['subpage', 'paragraph']);
    expect(editor.cursor).toBe(blocks[1]!.id);
  });

  it('turn into page writes the children as they are after the create (a collaborator added one meanwhile)', async () => {
    const blocks = [para('a', 'Sayfa olacak', [para('c1', 'Bir')])];
    const editor = fakeEditor(blocks);
    api.createPage.mockImplementation(async () => {
      blocks[0]!.children.push(para('c2', 'İki'));
      return { id: 'child', title: 'Sayfa olacak' };
    });
    await turnIntoPage(editor as never, 'a');
    expect(api.putContent).toHaveBeenCalledWith('child', { mode: 'append', blocks: [para('c1', 'Bir'), para('c2', 'İki')] });
    expect(blocks.map((b) => b.type)).toEqual(['subpage', 'paragraph']);
  });

  it('a failed content write trashes the new page and leaves the block', async () => {
    const blocks = [para('a', 'Sayfa olacak', [para('c1', 'Bir')])];
    api.putContent.mockRejectedValue(new Error('Kaydedilemedi'));
    expect(await insertChildPage(fakeEditor(blocks) as never, 'a', { title: 'Sayfa olacak', at: 'replace' })).toBeNull();
    expect(api.trashPage).toHaveBeenCalledWith('child');
    expect(blocks).toEqual([para('a', 'Sayfa olacak', [para('c1', 'Bir')])]);
    expect(toast).toHaveBeenCalledWith('Kaydedilemedi');
  });
});

describe('move up and down (the block menu on touch)', () => {
  it('move up on the second block swaps it with the first', () => {
    const blocks = [para('a', 'Bir'), para('b', 'İki'), para('c', 'Üç')];
    const editor = fakeEditor(blocks);
    moveBlockBy(editor as never, 'b', 'up');
    expect(blocks.map((b) => b.id)).toEqual(['b', 'a', 'c']);
    expect(editor.cursor).toBe('b');
  });

  it('move down on the second block swaps it with the third', () => {
    const blocks = [para('a', 'Bir'), para('b', 'İki'), para('c', 'Üç')];
    moveBlockBy(fakeEditor(blocks) as never, 'b', 'down');
    expect(blocks.map((b) => b.id)).toEqual(['a', 'c', 'b']);
  });

  it('move up is disabled on the first block, move down on the last, and neither does anything there', () => {
    const blocks = [para('a', 'Bir'), para('b', 'İki')];
    const editor = fakeEditor(blocks);
    expect(canMoveBlock(editor as never, 'a', 'up')).toBe(false);
    expect(canMoveBlock(editor as never, 'a', 'down')).toBe(true);
    expect(canMoveBlock(editor as never, 'b', 'down')).toBe(false);
    moveBlockBy(editor as never, 'a', 'up');
    moveBlockBy(editor as never, 'b', 'down');
    expect(blocks.map((b) => b.id)).toEqual(['a', 'b']);
  });
});

describe('move to', () => {
  it('a subpage block moves its page to the destination; the server moves the block, a copy left here goes (F7)', async () => {
    const sub: B = { id: 's', type: 'subpage', props: { pageId: 'p-9', label: 'Alt' }, children: [] };
    const blocks = [sub, para('z', 'Kalan')];
    await moveBlockTo(fakeEditor(blocks) as never, 's', { id: 'dest', title: 'Hedef' });
    expect(api.movePage).toHaveBeenCalledWith('p-9', { kind: 'page', id: 'dest' });
    // The move's relink appends the block to the destination (no second block from here).
    expect(api.putContent).not.toHaveBeenCalled();
    expect(blocks.map((b) => b.id)).toEqual(['z']);
  });

  it('a block a collaborator changed while it moved stays here too', async () => {
    const blocks = [para('a', 'Taşınacak'), para('z', 'Kalan')];
    api.putContent.mockImplementation(async () => {
      blocks[0] = para('a', 'Taşınacak, düzeltildi');
      return { edited_at: 1 };
    });
    await moveBlockTo(fakeEditor(blocks) as never, 'a', { id: 'dest', title: 'Hedef' });
    expect(blocks.map((b) => b.id)).toEqual(['a', 'z']);
    expect(toast).toHaveBeenCalledWith(messages().editor.blockMenu.changedWhileMoving);
  });

  it('a plain block leaves once the destination took it', async () => {
    const blocks = [para('a', 'Taşınacak'), para('z', 'Kalan')];
    await moveBlockTo(fakeEditor(blocks) as never, 'a', { id: 'dest', title: 'Hedef' });
    expect(api.movePage).not.toHaveBeenCalled();
    expect(blocks.map((b) => b.id)).toEqual(['z']);
  });
});

describe('files carried to another page (fix round 1, R18)', () => {
  it('"Taşı" copies the block\'s file under the destination and sends the new address', async () => {
    const blocks = [image('i', `/api/files/${HERE}/${FILE}`), para('z', 'Kalan')];
    await moveBlockTo(fakeEditor(blocks) as never, 'i', { id: DEST, title: 'Hedef' });
    expect(api.copyFile).toHaveBeenCalledWith(`/api/files/${HERE}/${FILE}`, DEST);
    expect(api.putContent).toHaveBeenCalledWith(DEST, { mode: 'append', blocks: [image('i', `/api/files/${DEST}/${COPY}`)] });
    expect(blocks.map((b) => b.id)).toEqual(['z']);
  });

  it('"Dönüştür › Sayfa" copies the children\'s files (nested too) under the new page', async () => {
    api.createPage.mockResolvedValue({ id: CHILD, title: 'Sayfa olacak' });
    const blocks = [para('a', 'Sayfa olacak', [para('c1', 'Bir', [image('i', `/api/files/${OTHER}/${FILE}`)])])];
    await turnIntoPage(fakeEditor(blocks) as never, 'a');
    expect(api.copyFile).toHaveBeenCalledWith(`/api/files/${OTHER}/${FILE}`, CHILD);
    expect(api.putContent).toHaveBeenCalledWith(CHILD, { mode: 'append', blocks: [para('c1', 'Bir', [image('i', `/api/files/${CHILD}/${COPY}`)])] });
  });

  it('a failed copy shows the server\'s text and keeps the old address; files of the page itself and other sites are left alone', async () => {
    api.copyFile.mockRejectedValue(Object.assign(new Error('Dosya alanı doldu'), { code: 'storage_full' }));
    const own = image('o', `/api/files/${DEST}/${FILE}`);
    const web = image('w', 'https://example.test/a.png');
    const blocks = [image('i', `/api/files/${HERE}/${FILE}`), own, web];
    for (const id of ['i', 'o', 'w']) await moveBlockTo(fakeEditor(blocks) as never, id, { id: DEST, title: 'Hedef' });
    expect(api.copyFile).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(messages().errors.storage_full);
    expect(api.putContent).toHaveBeenNthCalledWith(1, DEST, { mode: 'append', blocks: [image('i', `/api/files/${HERE}/${FILE}`)] });
  });

  it('a page\'s file: icon or cover of another page is copied under it', async () => {
    const { carryFileValue } = await import('../src/page/file-copies');
    expect(await carryFileValue(`file:${OTHER}/${FILE}`, HERE)).toBe(`file:${HERE}/${COPY}`);
    expect(await carryFileValue(`file:${HERE}/${FILE}`, HERE)).toBe(`file:${HERE}/${FILE}`);
    expect(await carryFileValue('🚀', HERE)).toBe('🚀');
    expect(api.copyFile).toHaveBeenCalledTimes(1);
  });
});

describe('duplicating a subpage block (P4-R17 c)', () => {
  it('copies its page (no block from the server) and points a new block after it at the copy', async () => {
    tree.byId.set(CHILD, { parent_id: 'parent', parent_kind: 'page' });
    api.duplicatePage.mockResolvedValue({ id: COPY, title: 'Alt' });
    const blocks: B[] = [{ id: 's1', type: 'subpage', props: { pageId: CHILD, label: 'Alt' }, children: [] }, para('p2', 'sonra')];
    const editor = fakeEditor(blocks);
    expect(duplicateBlock(editor as never, 's1')).toBeNull();
    await vi.waitFor(() => expect(blocks).toHaveLength(3));
    expect(api.duplicatePage).toHaveBeenCalledWith(CHILD, { subpage_block: false });
    expect(blocks.map((b) => [b.type, b.props.pageId])).toEqual([['subpage', CHILD], ['subpage', COPY], ['paragraph', undefined]]);
    expect(toast).toHaveBeenCalledWith(messages().rowMenu.duplicating);
  });

  it('a second ⌘D while the copy is in flight sends no second request (P4-R83 I3)', async () => {
    tree.byId.set(CHILD, { parent_id: 'parent', parent_kind: 'page' });
    let answer!: (v: { id: string; title: string }) => void;
    api.duplicatePage.mockReset();
    api.duplicatePage.mockReturnValue(new Promise((r) => (answer = r)));
    const blocks: B[] = [{ id: 's1', type: 'subpage', props: { pageId: CHILD, label: 'Alt' }, children: [] }];
    const editor = fakeEditor(blocks);
    for (let i = 0; i < 10; i++) duplicateBlock(editor as never, 's1');
    expect(api.duplicatePage).toHaveBeenCalledTimes(1);
    answer({ id: COPY, title: 'Alt' });
    await vi.waitFor(() => expect(blocks).toHaveLength(2));
    // Done: the next press copies again.
    api.duplicatePage.mockResolvedValue({ id: COPY, title: 'Alt' });
    duplicateBlock(editor as never, 's1');
    expect(api.duplicatePage).toHaveBeenCalledTimes(2);
  });

  it('a refused copy shows the error and adds no block', async () => {
    api.duplicatePage.mockRejectedValue(Object.assign(new Error('Bu işlem için izniniz yok.'), { code: 'forbidden' }));
    const blocks: B[] = [{ id: 's1', type: 'subpage', props: { pageId: CHILD, label: 'Alt' }, children: [] }];
    duplicateBlock(fakeEditor(blocks) as never, 's1');
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    expect(blocks).toHaveLength(1);
  });

  it('a subpage block outside its page\'s parent is a link: the copy gets its block in its own parent, this page a link (P4-R73 M4)', async () => {
    tree.byId.set(CHILD, { parent_id: OTHER, parent_kind: 'page' });
    api.duplicatePage.mockResolvedValue({ id: COPY, title: 'Alt' });
    const blocks: B[] = [{ id: 's1', type: 'subpage', props: { pageId: CHILD, label: 'Alt' }, children: [] }];
    duplicateBlock(fakeEditor(blocks) as never, 's1');
    await vi.waitFor(() => expect(blocks).toHaveLength(2));
    expect(api.duplicatePage).toHaveBeenCalledWith(CHILD, {});
    expect([blocks[1]!.type, blocks[1]!.props.pageId]).toEqual(['pageLink', COPY]);
  });
});
