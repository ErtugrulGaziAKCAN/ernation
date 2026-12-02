// @vitest-environment jsdom
import './jsdom-editor-env';
import { defaultView, type PropertyDef, type Schema } from '@ernation/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbRow } from '../src/api';
import type { DbState, DbStore } from '../src/database/db-store';

// Every renderer of store rows reports its drawn window (P5-R83 I2): the list is not virtual, so it
// reports the lines an IntersectionObserver finds in view. Without it a notice re-reads only the
// first page and the rows near the first page, and row 250 of a list keeps its old values.

vi.mock('../src/ui/toast', () => ({ toast: () => undefined, Toasts: () => null }));
const { List } = await import('../src/database/list/List');
const { useCellCtx } = await import('../src/database/DatabaseView');

/** A fake IntersectionObserver: the test says which observed lines are in view. */
let observers: { cb: IntersectionObserverCallback; els: Element[] }[] = [];
class FakeObserver {
  els: Element[] = [];
  constructor(public cb: IntersectionObserverCallback) {
    observers.push(this);
  }
  observe(el: Element) {
    this.els.push(el);
  }
  disconnect() {
    observers = observers.filter((o) => o !== (this as unknown));
  }
  unobserve() {}
  takeRecords() {
    return [];
  }
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  observers = [];
  vi.stubGlobal('IntersectionObserver', FakeObserver);
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => setTimeout(() => f(0), 0) as unknown as number);
  vi.stubGlobal('cancelAnimationFrame', (h: number) => clearTimeout(h));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const SCHEMA: Schema = { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} } as PropertyDef], sub_items: null };
const row = (i: number) => ({ id: `r${i}`, title: `Satır ${i}`, icon: null, values: {}, edited_at: 1, level: 'full', locked: false, parent_item: null }) as unknown as DbRow;

describe('the list view and the store window', () => {
  it('reports the list indexes of the lines in view to setWindow', async () => {
    const view = defaultView('list', SCHEMA, { id: 'v1', name: 'Liste' });
    const rows = Array.from({ length: 300 }, (_, i) => row(i));
    const state = { status: 'ready', view, rows, total: 1000, gap: null, hasMore: true, loadingMore: false, staleRows: new Set(), groups: [], subGroups: [], people: {} } as unknown as DbState;
    const store = { dbId: 'd', setWindow: vi.fn(), loadMore: vi.fn(async () => undefined), jumpToEnd: vi.fn(), loadAt: vi.fn() } as unknown as DbStore;
    function Probe() {
      const ctx = useCellCtx();
      return <List label="Liste" store={store} state={state} schema={SCHEMA} properties={SCHEMA.properties} ctx={ctx} writable canAddRows onOpenRow={() => undefined} />;
    }
    act(() => root.render(<Probe />));
    const o = observers.at(-1)!;
    expect(o.els).toHaveLength(300);
    // The reader scrolled to rows 240–260.
    const entries = o.els.map((el) => ({ target: el, isIntersecting: Number((el as HTMLElement).dataset.index) >= 240 && Number((el as HTMLElement).dataset.index) <= 260 }));
    await act(async () => {
      o.cb(entries as unknown as IntersectionObserverEntry[], o as unknown as IntersectionObserver);
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(store.setWindow).toHaveBeenLastCalledWith(240, 260);
    // A list loads its next page from "Daha fazla yükle" only.
    expect(store.loadMore).not.toHaveBeenCalled();
    expect(store.loadAt).not.toHaveBeenCalled();
  });
});
