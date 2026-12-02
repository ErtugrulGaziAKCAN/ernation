import { describe, expect, it } from 'vitest';
import type { PageDetail, TreePage } from '../src/api';
import { applyMeta, bodyEditable, pageState, setRoomView, unlockForMe, type PageState } from '../src/page/page-state';

// When the open page's body takes typing (Plan 3 Task 5): the content-write level, a live page,
// the room's write right and the lock ("Bana aç" for this tab only).

const tree = (level: TreePage['level']): TreePage => ({
  id: 'p1', parent_id: 't1', parent_kind: 'teamspace', kind: 'page', title: 'Sayfa', icon: null, position: 'a0', space_kind: 'teamspace', space_id: 't1', level,
});
const detail = (over: Partial<PageDetail> = {}): PageDetail => ({
  ...tree('edit'), cover: null, locked: false, font: 'default', small_text: false, full_width: false, edited_at: 1, edited_by: null, trashed_at: null, ...over,
});
const state = (over: Partial<PageState> = {}): PageState => ({
  detail: detail(), failed: false, room: { status: 'synced', readonly: false, tooLarge: false, ended: null }, unlocked: false, ...over,
});

describe('bodyEditable', () => {
  it('needs the content-write level of the page detail (reloaded when the room says the right changed)', () => {
    expect(bodyEditable(tree('edit_content'), state({ detail: detail({ level: 'edit_content' }) }))).toBe(true);
    expect(bodyEditable(tree('edit'), state({ detail: detail({ level: 'view' }) }))).toBe(false);
    expect(bodyEditable(tree('edit'), state({ detail: null }))).toBe(false);
    // Raised while the page is open: the tree row is stale until the next tree poll, the detail is fresh.
    expect(bodyEditable(tree('view'), state({ detail: detail({ level: 'edit_content' }) }))).toBe(true);
  });

  it('is off on a trashed page, when the room says read-only, and after the room ended', () => {
    expect(bodyEditable(tree('full'), state({ detail: detail({ trashed_at: 5 }) }))).toBe(false);
    expect(bodyEditable(tree('full'), state({ room: { status: 'synced', readonly: true, tooLarge: false, ended: null } }))).toBe(false);
    expect(bodyEditable(tree('full'), state({ room: { status: 'synced', readonly: false, tooLarge: false, ended: 'no_access' } }))).toBe(false);
    // Reconnecting or too large: typing goes on (Yjs keeps it).
    expect(bodyEditable(tree('full'), state({ room: { status: 'reconnecting', readonly: false, tooLarge: true, ended: null } }))).toBe(true);
  });

  it("a database template's body takes typing only with edit (P6-R65 I1)", () => {
    expect(bodyEditable(tree('edit_content'), state({ detail: detail({ level: 'edit_content', template: true }) }))).toBe(false);
    expect(bodyEditable(tree('edit'), state({ detail: detail({ level: 'edit', template: true }) }))).toBe(true);
  });

  it('a locked page takes typing only after "Bana aç"', () => {
    expect(bodyEditable(tree('full'), state({ detail: detail({ locked: true }) }))).toBe(false);
    expect(bodyEditable(tree('full'), state({ detail: detail({ locked: true }), unlocked: true }))).toBe(true);
  });
});

describe('page state', () => {
  it('meta that arrives before the page detail changes nothing', () => {
    const id = 'p-state';
    setRoomView(id, { status: 'synced' });
    expect(pageState(id).detail).toBeNull();
    applyMeta(id, { font: 'serif' });
    expect(pageState(id).detail).toBeNull();
  });

  it('applies meta onto the detail; a new lock (by anyone) ends this tab’s "Bana aç"', async () => {
    const id = 'p1';
    const { api } = await import('../src/api');
    const real = api.getPage;
    api.getPage = async () => detail({ locked: true });
    try {
      const { loadPage } = await import('../src/page/page-state');
      await loadPage(id);
    } finally {
      api.getPage = real;
    }
    unlockForMe(id);
    applyMeta(id, { font: 'mono', small_text: true });
    expect(pageState(id)).toMatchObject({ unlocked: true, detail: { font: 'mono', small_text: true, locked: true } });
    applyMeta(id, { locked: false });
    applyMeta(id, { locked: true });
    expect(pageState(id).unlocked).toBe(false);
  });

  it('backlinks: a loaded list keeps a count past 200; a shorter list is all of them; a mode from off marks the list stale', async () => {
    const id = 'p-backlinks';
    const { api } = await import('../src/api');
    const { loadPage, setBacklinks } = await import('../src/page/page-state');
    const link = (i: number) => ({ id: `l${i}`, title: `Bağlanan ${i}`, icon: null, kind: 'page' as const });
    const real = api.getPage;
    api.getPage = async () => detail({ id, backlinks: { mode: 'popover', count: 250, first: [link(0)] } });
    try {
      await loadPage(id);
    } finally {
      api.getPage = real;
    }
    setBacklinks(id, Array.from({ length: 200 }, (_, i) => link(i)));
    expect(pageState(id).detail!.backlinks).toMatchObject({ mode: 'popover', count: 250 });
    expect(pageState(id).detail!.backlinks!.first).toHaveLength(20);
    setBacklinks(id, [link(1), link(2)]);
    expect(pageState(id).detail!.backlinks!.count).toBe(2);
    applyMeta(id, { backlinks: 'off' });
    applyMeta(id, { backlinks: 'expanded' });
    expect(pageState(id).detail!.backlinks).toMatchObject({ mode: 'expanded', stale: true });
  });

  it('backlinks switched on from off: the detail is read again only after the PATCH landed (re-review m-B)', async () => {
    const id = 'p-backlinks-on';
    const { api } = await import('../src/api');
    const { loadPage, savePage } = await import('../src/page/page-state');
    const real = { get: api.getPage, patch: api.patchPage };
    const calls: string[] = [];
    let landed = false;
    api.getPage = async () => {
      calls.push(landed ? 'get-after' : 'get-before');
      return detail({ id, backlinks: landed ? { mode: 'expanded', count: 3, first: [] } : { mode: 'off', count: 0, first: [] } });
    };
    try {
      await loadPage(id);
      calls.length = 0;
      api.patchPage = async () => {
        calls.push('patch');
        landed = true;
        return detail({ id, backlinks: { mode: 'expanded' } });
      };
      await savePage(id, { backlinks: 'expanded' });
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      api.getPage = real.get;
      api.patchPage = real.patch;
    }
    expect(calls).toEqual(['patch', 'get-after']);
    expect(pageState(id).detail!.backlinks).toEqual({ mode: 'expanded', count: 3, first: [] });
  });
});
