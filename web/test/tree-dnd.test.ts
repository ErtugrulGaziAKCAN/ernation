import { describe, expect, it } from 'vitest';
import type { Tree, TreePage } from '../src/api';
import { dropOnPage, dropOnSpace, favoriteAfter, moveNotice, zoneAt } from '../src/shell/dnd';
import { ancestors, buildModel, childrenOf, rootOf, teamspaceKey } from '../src/shell/tree-model';

const TS = 'ts1';
const ME = 'me';
const page = (id: string, parent: string | null, kind: TreePage['parent_kind'], position: string, extra: Partial<TreePage> = {}): TreePage => ({
  id,
  parent_id: parent,
  parent_kind: kind,
  kind: 'page',
  title: id,
  icon: null,
  position,
  space_kind: kind === 'private' ? 'private' : 'teamspace',
  space_id: TS,
  level: 'full',
  ...extra,
});

const tree: Tree = {
  teamspaces: [{ id: TS, name: 'Genel', icon: null, access: 'open', role: 'owner' }],
  pages: [
    page('b', TS, 'teamspace', 'a1'),
    page('a', TS, 'teamspace', 'a0'),
    page('c', TS, 'teamspace', 'a2'),
    page('a-1', 'a', 'page', 'a0'),
    page('a-1-x', 'a-1', 'page', 'a0'),
    page('row', 'a', 'database', 'a1', { kind: 'row' }),
    page('mine', ME, 'private', 'a0', { space_id: ME }),
    page('lone', null, null, 'a0'),
  ],
  favorites: ['c', 'gone', 'a'],
  shared: ['lone'],
  epoch: 'e',
  seq: 0,
};
const m = buildModel(tree);

describe('tree model', () => {
  it('sorts children by position and leaves database rows out of the sidebar', () => {
    expect(childrenOf(m, teamspaceKey(TS)).map((p) => p.id)).toEqual(['a', 'b', 'c']);
    expect(childrenOf(m, 'a').map((p) => p.id)).toEqual(['a-1']);
  });

  it('drops favorites that are not in the tree', () => {
    expect(m.favorites).toEqual(['c', 'a']);
  });

  it('walks ancestors top first and finds the root', () => {
    expect(ancestors(m, 'a-1-x').map((p) => p.id)).toEqual(['a', 'a-1']);
    expect(rootOf(m, 'a-1-x')).toEqual({ kind: 'teamspace', id: TS });
    expect(rootOf(m, 'mine')).toEqual({ kind: 'private' });
    expect(rootOf(m, 'lone')).toEqual({ kind: 'shared' });
  });
});

describe('sidebar drag and drop', () => {
  it('splits a row into before / inside / after', () => {
    expect(zoneAt(2, 30)).toBe('before');
    expect(zoneAt(15, 30)).toBe('inside');
    expect(zoneAt(28, 30)).toBe('after');
    expect(zoneAt(14, 30, false)).toBe('before');
    expect(zoneAt(16, 30, false)).toBe('after');
  });

  it('dropping inside a page makes it the parent', () => {
    expect(dropOnPage(m, 'c', 'a', 'inside')).toEqual({ parent: { kind: 'page', id: 'a' }, after: undefined });
  });

  it('dropping before a row goes after its previous sibling (the dragged page left out), or first', () => {
    expect(dropOnPage(m, 'c', 'b', 'before')).toEqual({ parent: { kind: 'teamspace', id: TS }, after: 'a' });
    expect(dropOnPage(m, 'a', 'c', 'before')).toEqual({ parent: { kind: 'teamspace', id: TS }, after: 'b' });
    expect(dropOnPage(m, 'c', 'a', 'before')).toEqual({ parent: { kind: 'teamspace', id: TS }, after: null });
  });

  it('dropping after a row goes right after it, also across sections', () => {
    expect(dropOnPage(m, 'a-1', 'b', 'after')).toEqual({ parent: { kind: 'teamspace', id: TS }, after: 'b' });
    expect(dropOnPage(m, 'a', 'mine', 'after')).toEqual({ parent: { kind: 'private', id: ME }, after: 'mine' });
  });

  it('never drops a page onto itself or below itself', () => {
    expect(dropOnPage(m, 'a', 'a', 'inside')).toBeNull();
    expect(dropOnPage(m, 'a', 'a-1-x', 'inside')).toBeNull();
    expect(dropOnPage(m, 'a', 'a-1', 'after')).toBeNull();
  });

  it('a shared root with a hidden parent only takes drops inside', () => {
    expect(dropOnPage(m, 'c', 'lone', 'before')).toBeNull();
    expect(dropOnPage(m, 'c', 'lone', 'inside')).toEqual({ parent: { kind: 'page', id: 'lone' }, after: undefined });
  });

  it('inside a database the page becomes its row; a row from a table drops like a page, but not into its own database (Task 4b)', () => {
    const withDb = buildModel({ ...tree, pages: [...tree.pages, page('db1', TS, 'teamspace', 'a3', { kind: 'database' }), page('db2', 'a', 'page', 'a2', { kind: 'database' })] });
    expect(dropOnPage(withDb, 'c', 'db1', 'inside')).toEqual({ parent: { kind: 'page', id: 'db1' }, after: undefined });
    // A row is in no tree: only with its database is it a known drag.
    expect(dropOnPage(withDb, 'r1', 'b', 'inside')).toBeNull();
    expect(dropOnPage(withDb, 'r1', 'b', 'inside', 'db1')).toEqual({ parent: { kind: 'page', id: 'b' }, after: undefined });
    expect(dropOnPage(withDb, 'r1', 'b', 'after', 'db1')).toEqual({ parent: { kind: 'teamspace', id: TS }, after: 'b' });
    expect(dropOnPage(withDb, 'r1', 'db2', 'inside', 'db1')).toEqual({ parent: { kind: 'page', id: 'db2' }, after: undefined });
    expect(dropOnPage(withDb, 'r1', 'db1', 'inside', 'db1')).toBeNull();
    expect(dropOnSpace(withDb, 'r1', { kind: 'private', id: ME })).toBeNull();
    expect(dropOnSpace(withDb, 'r1', { kind: 'private', id: ME }, 'db1')).toEqual({ parent: { kind: 'private', id: ME }, after: undefined });
  });

  it('says when a move turned a page into a row or dropped a row’s values (review 7)', () => {
    expect(moveNotice('row', false)).toBe('intoDatabase');
    expect(moveNotice('page', true)).toBe('outOfDatabase');
    // A row moved into another database loses its values too.
    expect(moveNotice('row', true)).toBe('rowToDatabase');
    expect(moveNotice('page', false)).toBeNull();
    expect(moveNotice('database', false)).toBeNull();
  });

  it('reorders favorites', () => {
    expect(favoriteAfter(['x', 'y', 'z'], 'z', 'y', 'before')).toBe('x');
    expect(favoriteAfter(['x', 'y', 'z'], 'z', 'x', 'before')).toBeNull();
    expect(favoriteAfter(['x', 'y', 'z'], 'x', 'z', 'after')).toBe('z');
  });
});

describe('pages of the open Notion import (Plan 8 Task 1)', () => {
  const im = buildModel({
    ...tree,
    pages: [
      page('n', TS, 'teamspace', 'a3', { imported: true, level: 'view' }),
      page('n-1', 'n', 'page', 'a0', { imported: true, level: 'view' }),
      page('q', TS, 'teamspace', 'a4'),
    ],
    favorites: [],
    shared: [],
  });

  it('nothing drops into an imported page or next to its children; an imported page does not move', () => {
    expect(dropOnPage(im, 'q', 'n', 'inside')).toBeNull();
    expect(dropOnPage(im, 'q', 'n-1', 'after')).toBeNull();
    expect(dropOnPage(im, 'n', 'q', 'after')).toBeNull();
    expect(dropOnPage(im, 'n-1', 'q', 'inside')).toBeNull();
  });

  it('an ordinary page still drops next to an imported one at the top of its teamspace', () => {
    expect(dropOnPage(im, 'q', 'n', 'before')).toEqual({ parent: { kind: 'teamspace', id: TS }, after: null });
  });
});
