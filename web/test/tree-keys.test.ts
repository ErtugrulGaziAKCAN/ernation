// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { KeyboardEvent } from 'react';
import { onTreeKey } from '../src/shell/tree-keys';

// ⌘D / Ctrl+D on a focused sidebar row duplicates the page (P4-R37): only through onTreeKey, never
// a shell shortcut, so the editor keeps its own ⌘D and the browser's bookmark dialog stays away.

function keyOn(item: HTMLElement, init: { key: string; metaKey?: boolean; ctrlKey?: boolean; repeat?: boolean }) {
  const preventDefault = vi.fn();
  const e = { ...init, metaKey: !!init.metaKey, ctrlKey: !!init.ctrlKey, shiftKey: false, altKey: false, target: item, currentTarget: item, preventDefault } as unknown as KeyboardEvent<HTMLElement>;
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
