// @vitest-environment jsdom
import './jsdom-editor-env';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { DbRow } from '../src/api';
import type { DbState, DbStore } from '../src/database/db-store';
import { useStoreWindow } from '../src/database/table/use-store-window';
import { flatten } from '../src/database/table/virtual-rows';

// The store's side of a virtual list, shared by the table, the gallery and the board (Task 12
// review I5): the drawn items' list indexes go to setWindow once per change, and a placeholder near
// the window loads the next page.

const row = (id: string) => ({ id, title: id, values: {} }) as DbRow;

describe('useStoreWindow', () => {
  it('reports the drawn list indexes once and loads the next page near a placeholder', () => {
    const store = { setWindow: vi.fn(), loadMore: vi.fn(async () => undefined), jumpToEnd: vi.fn(async () => undefined) } as unknown as DbStore;
    const rows = [row('a'), row('b'), row('c')];
    const state = { status: 'ready', rows, total: 10, gap: null, hasMore: true, loadingMore: false, staleRows: new Set() } as unknown as DbState;
    const items = flatten({ rows, gap: null, total: 10 }, null, new Set());
    function Probe({ end }: { end: number }) {
      useStoreWindow(store, state, items, 0, end, null);
      return null;
    }
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() => root.render(<Probe end={5} />));
    expect(store.setWindow).toHaveBeenCalledWith(0, 4);
    expect(store.loadMore).toHaveBeenCalledTimes(1);
    act(() => root.render(<Probe end={5} />));
    expect(store.setWindow).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });
});
