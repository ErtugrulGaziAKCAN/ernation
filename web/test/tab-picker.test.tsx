// @vitest-environment jsdom
import './jsdom-editor-env';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tree, TreePage } from '../src/api';
import { setLocale } from '../src/i18n';
import { recentsStore } from '../src/shell/recents-store';
import { TabPicker } from '../src/shell/TabPicker';
import { Tabs } from '../src/shell/Tabs';
import { initTabs, tabsStore } from '../src/shell/tabs-store';
import { buildModel } from '../src/shell/tree-model';

// The tab strip's "+" (TabPicker): quick find over the pages of the sidebar tree, the recent pages
// while nothing is typed, ↑/↓ + Enter open the page in a new tab, Escape opens nothing. It never
// lists a page the tree does not hold (the server's masking), nor a database row.

const ME = 'me-picker';
const page = (id: string, title: string, extra: Partial<TreePage> = {}): TreePage => ({
  id, parent_id: 'ts', parent_kind: 'teamspace', kind: 'page', title, icon: null, position: `a${id}`, space_kind: 'teamspace', space_id: 'ts', level: 'full', ...extra,
});
const tree: Tree = {
  teamspaces: [{ id: 'ts', name: 'Genel', icon: null, access: 'open', role: 'owner' }],
  pages: [
    page('p1', 'Ekip Planı'),
    page('p2', 'Özel Not'),
    page('p3', 'Ekip toplantısı'),
    page('r1', 'Ekip satırı', { kind: 'row', parent_id: 'p1', parent_kind: 'database' }),
  ],
  favorites: [],
  shared: [],
  epoch: 'e',
  seq: 0,
};
const model = buildModel(tree);

let root: Root;
let anchor: HTMLButtonElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale('tr');
  localStorage.clear();
  document.body.replaceChildren();
  anchor = document.createElement('button');
  const host = document.createElement('div');
  document.body.append(anchor, host);
  root = createRoot(host);
  initTabs(ME);
});
afterEach(() => act(() => root.unmount()));

const options = () => [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent);
const input = () => document.querySelector<HTMLInputElement>('[role="combobox"]')!;
function type(text: string) {
  const el = input();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const key = (k: string) => act(() => void input().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
const tabPages = () => tabsStore().getState().tabs.map((t) => t.pageId);
const activePage = () => tabsStore().getState().tabs.find((t) => t.id === tabsStore().getState().activeId)?.pageId;

function render(onClose = vi.fn(), me = ME) {
  act(() => root.render(<TabPicker anchor={anchor} model={model} meId={me} onClose={onClose} />));
  return onClose;
}

describe('TabPicker', () => {
  it('with nothing typed lists the recent pages the tree holds, newest first, under "Son açılanlar"', () => {
    const recents = recentsStore(ME);
    for (const id of ['p3', 'hidden-page', 'p2']) recents.visit(id);
    render();
    expect(document.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('Yeni sekmede açılacak sayfa');
    expect(document.querySelector('.menu-heading')?.textContent).toBe('Son açılanlar');
    expect(options()).toEqual(['Özel Not', 'Ekip toplantısı']);
    expect(document.activeElement).toBe(input());
  });

  it('without recent pages lists the tree’s pages; typing searches them folded, never rows or pages the tree lacks', () => {
    render(vi.fn(), 'someone-new');
    expect(document.querySelector('.menu-heading')).toBeNull();
    expect(options().sort()).toEqual(['Ekip Planı', 'Ekip toplantısı', 'Özel Not']);
    type('EKİP');
    expect(options()).toEqual(['Ekip Planı', 'Ekip toplantısı']);
    // A long title is cut like the sidebar's; the option's tooltip holds all of it.
    expect(document.querySelector('[role="option"] .menu-label')?.getAttribute('title')).toBe('Ekip Planı');
    expect(document.querySelector('[role="option"]')?.hasAttribute('title')).toBe(false);
    // The status line is there before it has anything to say (screen readers announce a change, not a mount).
    expect(document.querySelector('[role="status"]')?.textContent).toBe('');
    expect(input().getAttribute('aria-expanded')).toBe('true');
    type('ozel');
    expect(options()).toEqual(['Özel Not']);
    type('satırı');
    expect(options()).toEqual([]);
    expect(document.querySelector('.menu-empty')?.textContent).toBe('Sonuç yok');
    // The empty line is outside the listbox, which then holds nothing but options (axe aria-required-children).
    expect(document.querySelector('[role="listbox"] .menu-empty')).toBeNull();
    expect(document.querySelector<HTMLElement>('[role="listbox"]')?.hidden).toBe(true);
    expect(input().getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Sonuç yok');
  });

  it('↓ and Enter open the chosen page in a new tab after the active one and close the picker', () => {
    const onClose = render();
    const before = tabPages();
    type('ekip');
    key('ArrowDown');
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toBe('Ekip toplantısı');
    key('Enter');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(tabPages()).toEqual([...before, 'p3']);
    expect(activePage()).toBe('p3');
  });

  it('Escape opens nothing', () => {
    const onClose = render();
    const before = tabsStore().getState();
    type('ekip');
    act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(tabsStore().getState()).toBe(before);
  });
});

describe('the tab strip’s "+"', () => {
  it('says what it does, and before the tree is read it opens an empty tab instead of staying dead', () => {
    act(() => root.render(<Tabs model={null} meId={ME} />));
    const add = document.querySelector<HTMLButtonElement>('.tab-add')!;
    expect(add.getAttribute('aria-label')).toBe('Yeni sekme');
    expect(add.title).toBe('Yeni sekmede bir sayfa aç');
    expect(add.disabled).toBe(false);
    const before = tabPages().length;
    act(() => add.click());
    expect(tabPages().length).toBe(before + 1);
    expect(activePage()).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // With the tree, it asks which page.
    act(() => root.render(<Tabs model={model} meId={ME} />));
    act(() => add.click());
    expect(document.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('Yeni sekmede açılacak sayfa');
    expect(tabPages().length).toBe(before + 1);
  });
});
