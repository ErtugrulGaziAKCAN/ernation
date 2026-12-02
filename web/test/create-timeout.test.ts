// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

// A page create that timed out reads the tree again so a page the server made anyway shows, but
// does not wait for that read: a stalled server must not keep the button busy (P6-R71 re-review 2, R2).

vi.hoisted(() => {
  // theme.ts reads the colour scheme when it loads.
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
});
const createPage = vi.hoisted(() => vi.fn());
const refreshTree = vi.hoisted(() => vi.fn(() => new Promise<void>(() => {})));
vi.mock('../src/api', async (orig) => ({ ...(await orig<typeof import('../src/api')>()), api: { createPage } }));
vi.mock('../src/shell/tree-store', () => ({ refreshTree, patchLocalPage: vi.fn(), setLocalFavorite: vi.fn() }));
vi.mock('../src/ui/toast', () => ({ toast: vi.fn() }));

import { ApiError, TIMED_OUT } from '../src/api';
import { createPage as create } from '../src/shell/actions';

describe('createPage after a timeout', () => {
  it('reads the tree again without waiting for it, and frees its parent at once', async () => {
    createPage.mockRejectedValue(new ApiError(0, 'zaman aşımı', TIMED_OUT));
    const parent = { kind: 'private' as const, id: 'me' };
    const done = await Promise.race([create(parent), new Promise((r) => setTimeout(() => r('stuck'), 200))]);
    expect(done).toBeNull();
    expect(refreshTree).toHaveBeenCalledTimes(1);
    // The same parent may be pressed again: its guard is released.
    await Promise.race([create(parent), new Promise((r) => setTimeout(r, 200))]);
    expect(createPage).toHaveBeenCalledTimes(2);
  });
});
