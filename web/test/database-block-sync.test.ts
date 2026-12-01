import { describe, expect, it } from 'vitest';
import { subpageEffects, type BlockChange } from '../src/editor/subpage-sync';

// Inline database blocks (Plan 5 Task 10, F13, F15): a `database` block with no link is its
// database, as a subpage block is its page; a linked view block is only a view, whose
// `linked_views` row goes with it. Only this person's own changes count.

const inline = (databaseId: string) => ({ id: `b-${databaseId}`, type: 'database', props: { databaseId, linkId: '' }, children: [] });
const linked = (databaseId: string, linkId: string, id = 'b1') => ({ id, type: 'database', props: { databaseId, linkId }, children: [] });
const para = (children: ReturnType<typeof inline>[] = []) => ({ type: 'paragraph', props: {}, children });
const ch = (type: BlockChange['type'], block: BlockChange['block'], source = 'local'): BlockChange => ({ type, block, source: { type: source } });
const none = new Set<string>();

describe('database blocks in subpageEffects', () => {
  it('deleting an inline database block trashes the database', () => {
    expect(subpageEffects([ch('delete', inline('d1'))], none, none)).toEqual({ trash: ['d1'], restore: [], unlink: [] });
    expect(subpageEffects([ch('delete', para([inline('d2')]))], none, none).trash).toEqual(['d2']);
    // Undoing it brings the database back.
    expect(subpageEffects([ch('insert', inline('d1'), 'undo-redo')], new Set(['d1']), none).restore).toEqual(['d1']);
  });

  it('deleting an inline database block pasted into another page leaves the database live', () => {
    expect(subpageEffects([ch('delete', inline('d1'))], none, none, () => false, () => false).trash).toEqual([]);
  });

  it('deleting a linked block deletes its own link row (named with its block), never the database', () => {
    expect(subpageEffects([ch('delete', linked('d1', 'l1'))], none, none)).toEqual({ trash: [], restore: [], unlink: [{ link: 'l1', block: 'b1' }] });
    // A move inside the page (deleted and inserted in one change) keeps it.
    expect(subpageEffects([ch('delete', linked('d1', 'l1')), ch('insert', linked('d1', 'l1'))], none, none).unlink).toEqual([]);
    // Another block still showing the link (a copy not rewritten yet) keeps it.
    expect(subpageEffects([ch('delete', linked('d1', 'l1'))], none, none, () => false, () => true, (l) => l === 'l1').unlink).toEqual([]);
  });

  it('deleting a linked block whose link belongs to another block leaves the link (P5-R77)', () => {
    const owns = (l: { link: string; block: string }) => !(l.link === 'l1' && l.block === 'copy');
    expect(subpageEffects([ch('delete', linked('d1', 'l1', 'copy'))], none, none, () => false, () => true, () => false, owns).unlink).toEqual([]);
    // Undo of a paste is a local delete too: the same rule.
    expect(subpageEffects([ch('delete', linked('d1', 'l1', 'copy'), 'undo-redo')], none, none, () => false, () => true, () => false, owns).unlink).toEqual([]);
  });

  it('a remote change that removes a block causes no write', () => {
    expect(subpageEffects([ch('delete', inline('d1'), 'yjs-remote'), ch('delete', linked('d2', 'l2'), 'yjs-remote')], none, none)).toEqual({ trash: [], restore: [], unlink: [] });
  });
});
