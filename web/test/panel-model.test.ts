import type { ThreadData } from '@blocknote/core/comments';
import { describe, expect, it } from 'vitest';
import { filterThreads, isOrphaned, orderThreads, type OrderContext } from '../src/comments/panel-model';

// The comments panel's model (Plan 6 Task 5): the order the panel lists a page's threads in, and
// its "Açık" / "Çözülmüş" tabs and "Kişi" filter.

let clock = 0;
type Over = { metadata: ThreadData['metadata']; resolved?: boolean; deleted?: boolean; authors?: string[]; at?: number };
function thread(id: string, over: Over): ThreadData {
  const at = new Date(over.at ?? ++clock);
  const comments = (over.authors ?? ['u-owner']).map((userId, i) => ({
    type: 'comment',
    id: `${id}-c${i}`,
    userId,
    createdAt: at,
    updatedAt: at,
    reactions: [],
    metadata: { author: { id: userId, name: userId } },
    body: [],
  }));
  return {
    type: 'thread',
    id,
    createdAt: at,
    updatedAt: at,
    comments,
    resolved: over.resolved ?? false,
    metadata: over.metadata,
    ...(over.deleted ? { deletedAt: at } : {}),
  } as unknown as ThreadData;
}

const ids = (list: ThreadData[]) => list.map((t) => t.id);

describe('orderThreads', () => {
  it('page threads come first, then property threads, then text threads in document order, orphans last', () => {
    const list = [
      thread('text-late', { metadata: { anchor: 'text', quote: 'son' } }),
      thread('orphan-text', { metadata: { anchor: 'text', quote: 'silinen' } }),
      thread('page-old', { metadata: { anchor: 'page' }, at: 10 }),
      thread('prop-b', { metadata: { anchor: 'property', property: 'p-b' } }),
      thread('block-mid', { metadata: { anchor: 'block', block: 'b-2' } }),
      thread('text-early', { metadata: { anchor: 'text', quote: 'ilk' } }),
      thread('prop-a', { metadata: { anchor: 'property', property: 'p-a' } }),
      thread('page-new', { metadata: { anchor: 'page' }, at: 20 }),
      thread('orphan-block', { metadata: { anchor: 'block', block: 'b-gone' } }),
      thread('orphan-prop', { metadata: { anchor: 'property', property: 'p-gone' } }),
    ];
    const ctx: OrderContext = {
      // text threads by their mark's start; block threads by their block's start
      positions: new Map([
        ['text-early', 3],
        ['block-mid', 20],
        ['text-late', 41],
      ]),
      blockOrder: ['b-1', 'b-2', 'b-3'],
      schemaOrder: ['p-a', 'p-b'],
    };
    expect(ids(orderThreads(list, ctx))).toEqual([
      'page-new',
      'page-old',
      'prop-a',
      'prop-b',
      'text-early',
      'block-mid',
      'text-late',
      // orphans: oldest first
      'orphan-text',
      'orphan-block',
      'orphan-prop',
    ]);
    // The input is left as it was.
    expect(list[0]!.id).toBe('text-late');
  });

  it('a block thread whose block is there but has no position follows the document order of its block', () => {
    const list = [
      thread('b3', { metadata: { anchor: 'block', block: 'b-3' } }),
      thread('b1', { metadata: { anchor: 'block', block: 'b-1' } }),
    ];
    expect(ids(orderThreads(list, { positions: new Map(), blockOrder: ['b-1', 'b-2', 'b-3'], schemaOrder: [] }))).toEqual(['b1', 'b3']);
  });

  it('a property thread is orphaned only when its property left the schema; a page thread never is', () => {
    const ctx: OrderContext = { positions: new Map(), blockOrder: [], schemaOrder: ['p-a'] };
    expect(isOrphaned(thread('x', { metadata: { anchor: 'property', property: 'p-a' } }), ctx)).toBe(false);
    expect(isOrphaned(thread('y', { metadata: { anchor: 'property', property: 'p-z' } }), ctx)).toBe(true);
    expect(isOrphaned(thread('z', { metadata: { anchor: 'page' } }), ctx)).toBe(false);
    expect(isOrphaned(thread('w', { metadata: { anchor: 'text', quote: 'a' } }), ctx)).toBe(true);
  });
});

describe('filterThreads', () => {
  const list = [
    thread('open-owner', { metadata: { anchor: 'page' } }),
    thread('open-both', { metadata: { anchor: 'text', quote: 'a' }, authors: ['u-owner', 'u-member'] }),
    thread('resolved-member', { metadata: { anchor: 'text', quote: 'b' }, resolved: true, authors: ['u-member'] }),
    thread('resolved-owner', { metadata: { anchor: 'block', block: 'b-1' }, resolved: true }),
    thread('deleted', { metadata: { anchor: 'page' }, deleted: true, authors: ['u-member'] }),
    thread('reaction', { metadata: { anchor: 'text', quote: 'c', reaction_only: true }, authors: ['u-member'] }),
  ];

  it('the resolved filter shows only resolved threads', () => {
    expect(ids(filterThreads(list, { status: 'resolved', author: null }))).toEqual(['resolved-member', 'resolved-owner']);
    // Deleted threads and text reactions are never listed.
    expect(ids(filterThreads(list, { status: 'open', author: null }))).toEqual(['open-owner', 'open-both']);
  });

  it('the author filter keeps threads with any comment by that person', () => {
    expect(ids(filterThreads(list, { status: 'open', author: 'u-member' }))).toEqual(['open-both']);
    expect(ids(filterThreads(list, { status: 'resolved', author: 'u-member' }))).toEqual(['resolved-member']);
    expect(ids(filterThreads(list, { status: 'open', author: 'u-nobody' }))).toEqual([]);
  });
});
