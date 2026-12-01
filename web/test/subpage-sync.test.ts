import { describe, expect, it } from 'vitest';
import { subpageEffects, type BlockChange } from '../src/editor/subpage-sync';

const sub = (pageId: string) => ({ type: 'subpage', props: { pageId, label: 'Alt' }, children: [] });
const para = (children: ReturnType<typeof sub>[] = []) => ({ type: 'paragraph', props: {}, children });
const ch = (type: BlockChange['type'], block: BlockChange['block'], source = 'local'): BlockChange => ({ type, block, source: { type: source } });
const none = new Set<string>();

describe('subpageEffects (F7: a subpage block is its page)', () => {
  it('deleting a subpage block trashes its page, also when it sat under a deleted block', () => {
    expect(subpageEffects([ch('delete', sub('p1'))], none, none)).toEqual({ trash: ['p1'], restore: [], unlink: [] });
    expect(subpageEffects([ch('delete', para([sub('p2')]))], none, none)).toEqual({ trash: ['p2'], restore: [], unlink: [] });
  });

  it('a redo of the delete trashes it again; a cut is a delete', () => {
    expect(subpageEffects([ch('delete', sub('p1'), 'undo-redo')], none, none).trash).toEqual(['p1']);
  });

  it('undoing the delete (the block comes back) restores the page this editor trashed, and only that one', () => {
    expect(subpageEffects([ch('insert', sub('p1'), 'undo-redo')], new Set(['p1']), none)).toEqual({ trash: [], restore: ['p1'], unlink: [] });
    expect(subpageEffects([ch('insert', sub('p1'), 'paste')], new Set(['p1']), none).restore).toEqual(['p1']);
    // A new subpage block ("/Sayfa") or one of a page this editor did not trash: nothing.
    expect(subpageEffects([ch('insert', sub('p9'))], new Set(['p1']), none)).toEqual({ trash: [], restore: [], unlink: [] });
  });

  it('changes from the room never trash or restore (the server moving a block out, someone else deleting it)', () => {
    expect(subpageEffects([ch('delete', sub('p1'), 'yjs-remote'), ch('insert', sub('p2'), 'yjs-remote')], new Set(['p2']), none)).toEqual({ trash: [], restore: [], unlink: [] });
  });

  it('a move inside the page (deleted and inserted in one change) and a block "Taşı" carries away are not deletes', () => {
    expect(subpageEffects([ch('delete', sub('p1')), ch('insert', sub('p1'))], none, none)).toEqual({ trash: [], restore: [], unlink: [] });
    expect(subpageEffects([ch('move', sub('p1'))], none, none)).toEqual({ trash: [], restore: [], unlink: [] });
    expect(subpageEffects([ch('delete', sub('p1'))], none, new Set(['p1']))).toEqual({ trash: [], restore: [], unlink: [] });
  });

  it('deleting one of two blocks of the same page (a "Çoğalt" copy) keeps the page', () => {
    expect(subpageEffects([ch('delete', sub('p1'))], none, none, (id) => id === 'p1')).toEqual({ trash: [], restore: [], unlink: [] });
  });

  // P4-R17 (a): a subpage block is its page only in that page's parent; anywhere else it is a link.
  it('deleting a pasted subpage block in another page leaves the page live', () => {
    const childHere = (id: string) => id !== 'p1';
    expect(subpageEffects([ch('delete', sub('p1'))], none, none, () => false, childHere)).toEqual({ trash: [], restore: [], unlink: [] });
  });

  it("deleting a subpage block in the page's parent trashes the page", () => {
    const childHere = (id: string) => id === 'p1';
    expect(subpageEffects([ch('delete', sub('p1'))], none, none, () => false, childHere)).toEqual({ trash: ['p1'], restore: [], unlink: [] });
  });
});
