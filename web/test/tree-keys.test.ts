// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { KeyboardEvent } from 'react';
import { onTreeKey } from '../src/shell/tree-keys';

// ⌘D / Ctrl+D on a focused sidebar row duplicates the page (P4-R37): only through onTreeKey, never
// a shell shortcut, so the editor keeps its own ⌘D and the browser's bookmark dialog stays away.

function keyOn(item: HTMLElement, init: { key: string; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; repeat?: boolean }, target: HTMLElement = item) {
  const preventDefault = vi.fn();
  const e = { ...init, metaKey: !!init.metaKey, ctrlKey: !!init.ctrlKey, shiftKey: !!init.shiftKey, altKey: false, target, currentTarget: item, preventDefault } as unknown as KeyboardEvent<HTMLElement>;
  return { e, preventDefault };
}

describe('tree keys: duplicate', () => {
  const item = () => {
    const sidebar = document.createElement('div');
    sidebar.dataset.testid = 'sidebar';
    const el = document.createElement('div');
    el.setAttribute('role', 'treeitem');
    sidebar.append(el);
    document.body.append(sidebar);
    return el;
  };

  it('⌘D and Ctrl+D on a focused treeitem call duplicate and prevent the default', () => {
    for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
      const duplicate = vi.fn();
      const { e, preventDefault } = keyOn(item(), { key: 'd', ...mod });
      onTreeKey(e, false, () => {}, undefined, duplicate);
      expect(duplicate).toHaveBeenCalledTimes(1);
      expect(preventDefault).toHaveBeenCalled();
    }
  });

  it('a held ⌘D duplicates once: its key repeats do nothing but stay away from the browser (P4-R83 I3)', () => {
    const duplicate = vi.fn();
    const el = item();
    const first = keyOn(el, { key: 'd', metaKey: true });
    onTreeKey(first.e, false, () => {}, undefined, duplicate);
    for (let i = 0; i < 30; i++) {
      const held = keyOn(el, { key: 'd', metaKey: true, repeat: true });
      onTreeKey(held.e, false, () => {}, undefined, duplicate);
      expect(held.preventDefault).toHaveBeenCalled();
    }
    expect(duplicate).toHaveBeenCalledTimes(1);
  });

  it('without a duplicate handler the key is left alone', () => {
    const { e, preventDefault } = keyOn(item(), { key: 'd', metaKey: true });
    onTreeKey(e, false, () => {});
    expect(preventDefault).not.toHaveBeenCalled();
    // A plain "d" is not a duplicate either.
    const duplicate = vi.fn();
    const plain = keyOn(item(), { key: 'd' });
    onTreeKey(plain.e, false, () => {}, undefined, duplicate);
    expect(duplicate).not.toHaveBeenCalled();
    expect(plain.preventDefault).not.toHaveBeenCalled();
  });
});

describe('tree keys: the page menu from the keyboard (Plan 6 Task 13)', () => {
  const item = () => {
    const sidebar = document.createElement('div');
    sidebar.dataset.testid = 'sidebar';
    const el = document.createElement('div');
    el.setAttribute('role', 'treeitem');
    sidebar.append(el);
    document.body.append(sidebar);
    return el;
  };

  it('Shift+F10 and the context-menu key open the row\'s menu, as a right-click does, and keep the browser\'s menu away', () => {
    for (const init of [{ key: 'F10', shiftKey: true }, { key: 'ContextMenu' }]) {
      const menu = vi.fn();
      const { e, preventDefault } = keyOn(item(), init);
      onTreeKey(e, false, () => {}, undefined, undefined, menu);
      expect(menu).toHaveBeenCalledTimes(1);
      expect(preventDefault).toHaveBeenCalled();
    }
  });

  it('F10 alone, a key inside the row\'s buttons, or no menu handler leave the key alone', () => {
    const menu = vi.fn();
    const plain = keyOn(item(), { key: 'F10' });
    onTreeKey(plain.e, false, () => {}, undefined, undefined, menu);
    expect(plain.preventDefault).not.toHaveBeenCalled();
    const el = item();
    const button = document.createElement('button');
    el.append(button);
    const inner = keyOn(el, { key: 'ContextMenu' }, button);
    onTreeKey(inner.e, false, () => {}, undefined, undefined, menu);
    expect(menu).not.toHaveBeenCalled();
    const none = keyOn(item(), { key: 'ContextMenu' });
    onTreeKey(none.e, false, () => {});
    expect(none.preventDefault).not.toHaveBeenCalled();
  });
});
