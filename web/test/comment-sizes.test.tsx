// @vitest-environment jsdom
import './jsdom-editor-env';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useSizeWatch } from '../src/comments/size-watch';

// The margin threads' heights (Plan 6 Task 5, review round 1, finding 1): each thread is observed
// once, re-renders never observe it again, and only a real change of height asks for a new layout.
// The fake ResizeObserver behaves as the spec says: a new observation reports once, later only a
// changed size does.

const heights = new Map<Element, number>();
let observeCalls = 0;
let unobserveCalls = 0;
const observers = new Set<FakeObserver>();
class FakeObserver {
  private watched = new Map<Element, number>();
  private pending = new Set<Element>();
  constructor(private readonly cb: ResizeObserverCallback) {
    observers.add(this);
  }
  observe(el: Element) {
    observeCalls++;
    this.watched.set(el, -1);
    this.pending.add(el);
  }
  unobserve(el: Element) {
    unobserveCalls++;
    this.watched.delete(el);
    this.pending.delete(el);
  }
  disconnect() {
    this.watched.clear();
    this.pending.clear();
    observers.delete(this);
  }
  /** One frame: reports new observations and changed sizes. */
  frame() {
    for (const [el, last] of this.watched) if ((heights.get(el) ?? 0) !== last) this.pending.add(el);
    if (this.pending.size === 0) return;
    const entries = [...this.pending].map((el) => {
      this.watched.set(el, heights.get(el) ?? 0);
      return { target: el, contentRect: { height: heights.get(el) ?? 0 } } as unknown as ResizeObserverEntry;
    });
    this.pending.clear();
    this.cb(entries, this as unknown as ResizeObserver);
  }
}
const frame = () => act(() => [...observers].forEach((o) => o.frame()));

let saved: typeof ResizeObserver | undefined;
beforeEach(() => {
  saved = globalThis.ResizeObserver;
  globalThis.ResizeObserver = FakeObserver as unknown as typeof ResizeObserver;
  heights.clear();
  observeCalls = 0;
  unobserveCalls = 0;
});
afterEach(() => {
  globalThis.ResizeObserver = saved!;
});

describe('useSizeWatch', () => {
  it('observes each item once and settles: idle frames cause no render', () => {
    let renders = 0;
    let changes = 0;
    function Column({ ids }: { ids: string[] }) {
      const [, setTick] = useState(0);
      renders++;
      // As the margin does: a change asks for a new layout, which renders.
      const watch = useSizeWatch(() => {
        changes++;
        setTick((t) => t + 1);
      });
      return (
        <div>
          {ids.map((id) => (
            <div key={id} ref={watch(id)} />
          ))}
        </div>
      );
    }
    const root = createRoot(document.createElement('div'));
    act(() => root.render(<Column ids={['a', 'b', 'c']} />));
    expect(observeCalls).toBe(3);
    frame(); // the first report of the three new observations: one layout
    const settled = renders;
    expect(changes).toBe(1);
    for (let i = 0; i < 20; i++) frame();
    expect(renders).toBe(settled);
    expect(observeCalls).toBe(3);
    expect(unobserveCalls).toBe(0);
    // A re-render from elsewhere observes nothing again.
    act(() => root.render(<Column ids={['a', 'b', 'c']} />));
    frame();
    expect(observeCalls).toBe(3);
    expect(changes).toBe(1);
    act(() => root.unmount());
  });

  it('a real change of height asks once; a removed item is let go', () => {
    let changes = 0;
    function Column({ ids }: { ids: string[] }) {
      const watch = useSizeWatch(() => void changes++);
      return (
        <div>
          {ids.map((id) => (
            <div key={id} data-id={id} ref={watch(id)} />
          ))}
        </div>
      );
    }
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() => root.render(<Column ids={['a', 'b']} />));
    frame();
    changes = 0;
    heights.set(host.querySelector('[data-id="b"]')!, 120);
    frame();
    expect(changes).toBe(1);
    frame();
    expect(changes).toBe(1);
    act(() => root.render(<Column ids={['a']} />));
    expect(unobserveCalls).toBe(1);
    act(() => root.unmount());
  });
});
