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
});
