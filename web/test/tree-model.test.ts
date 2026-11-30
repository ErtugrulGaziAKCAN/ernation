import { describe, expect, it } from 'vitest';
import type { Tree, TreePage } from '../src/api';
import { buildModel, childrenOf, teamspaceKey } from '../src/shell/tree-model';

const page = (id: string, parent: string, parentKind: TreePage['parent_kind'], kind: TreePage['kind'] = 'page'): TreePage => ({
  id, parent_id: parent, parent_kind: parentKind, kind, title: id, icon: null, position: 'a', space_kind: 'teamspace', space_id: 'ts', level: 'edit',
});
const treeOf = (pages: TreePage[], extra: Partial<Tree> = {}): Tree => ({ teamspaces: [], pages, favorites: [], shared: [], epoch: 'e', seq: 1, ...extra });

describe('buildModel', () => {
  it('a page whose parent is not in the model is dropped with its descendants', () => {
    // `orphan` sits under a row (not in /api/tree, P4-R35); `child` and `grandchild` under it.
    const m = buildModel(treeOf([
      page('top', 'ts', 'teamspace'),
      page('db', 'top', 'page', 'database'),
      page('orphan', 'row-1', 'page'),
      page('child', 'orphan', 'page'),
      page('grandchild', 'child', 'page'),
      page('kept', 'top', 'page'),
    ], { favorites: ['child', 'kept'] }));
    expect([...m.byId.keys()].sort()).toEqual(['db', 'kept', 'top']);
    expect(childrenOf(m, 'top').map((p) => p.id).sort()).toEqual(['db', 'kept']);
    expect(childrenOf(m, 'orphan')).toEqual([]);
    expect(childrenOf(m, teamspaceKey('ts')).map((p) => p.id)).toEqual(['top']);
    expect(m.favorites).toEqual(['kept']);
  });

  it('keeps a shared page whose parent is hidden (no parent id) and its children', () => {
    const shared = { ...page('shared', 'x', 'page'), parent_id: null, parent_kind: null };
    const m = buildModel(treeOf([shared, page('under', 'shared', 'page')], { shared: ['shared'] }));
    expect([...m.byId.keys()].sort()).toEqual(['shared', 'under']);
    expect(m.shared).toEqual(['shared']);
  });
});
