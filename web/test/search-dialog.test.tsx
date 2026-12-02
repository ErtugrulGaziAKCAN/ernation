// @vitest-environment jsdom
import './jsdom-editor-env';
import type { SearchHit, SearchInput, SearchResult } from '@ernation/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type Tree, type TreePage } from '../src/api';
import { setLocale } from '../src/i18n';
import { closeSearch, openSearch, SearchWindow } from '../src/search/SearchDialog';
import { recentsStore } from '../src/shell/recents-store';
import { Tabs } from '../src/shell/Tabs';
import { initTabs, tabsStore } from '../src/shell/tabs-store';
import { buildModel } from '../src/shell/tree-model';
import { Toasts } from '../src/ui/toast';

// The quick find (Plan 6 Task 2): its new-tab mode takes over the tab strip's "+" picker (F25):
// recent pages while nothing is typed, typing searches through the server, ↑/↓ + Enter open the
// page in a new tab, Escape opens nothing. ⌘T (the desktop app) opens the tab first, and Escape
// leaves it. Paths come from the tree, never from a parent the server hid (F3).

const ME = 'me-search';
const page = (id: string, title: string, extra: Partial<TreePage> = {}): TreePage => ({
  id, parent_id: 'ts', parent_kind: 'teamspace', kind: 'page', title, icon: null, position: `a${id}`, space_kind: 'teamspace', space_id: 'ts', level: 'full', ...extra,
});
const tree: Tree = {
  teamspaces: [{ id: 'ts', name: 'Genel', icon: null, access: 'open', role: 'owner' }],
  pages: [
    page('p1', 'Ekip Planı', { kind: 'database' }),
    page('p2', 'Özel Not'),
    page('p3', 'Ekip toplantısı'),
    page('p4', 'Alt not', { parent_id: 'p3', parent_kind: 'page' }),
    page('r1', 'Ekip satırı', { kind: 'row', parent_id: 'p1', parent_kind: 'database' }),
  ],
  favorites: [],
  shared: [],
  epoch: 'e',
  seq: 0,
};
const model = buildModel(tree);

const hit = (id: string, title: string, extra: Partial<SearchHit> = {}): SearchHit => ({
  id, title, icon: null, kind: 'page', parent: null, space_kind: 'teamspace', space_id: 'ts', hit: 'title', snippet: null, created_at: 1, created_by: 'u', edited_at: Date.UTC(2026, 10, 3), ...extra,
});

let root: Root;
let search: ReturnType<typeof vi.fn<(input: SearchInput) => Promise<SearchResult>>>;
let answers: Map<string, SearchResult>;
beforeEach(() => {
  vi.useFakeTimers();
  setLocale('tr');
  localStorage.clear();
  document.body.replaceChildren();
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  initTabs(ME);
  answers = new Map();
  search = vi.fn(async (input: SearchInput) => answers.get(input.q) ?? { results: [], next_cursor: null, truncated: false });
  vi.spyOn(api, 'search').mockImplementation(search);
});
afterEach(() => {
  act(() => closeSearch());
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const titles = () => [...document.querySelectorAll('[role="option"] .search-item-title')].map((o) => o.textContent);
const paths = () => [...document.querySelectorAll('[role="option"]')].map((o) => o.querySelector('.search-item-path')?.textContent ?? '');
const input = () => document.querySelector<HTMLInputElement>('[role="combobox"]')!;
const status = () => document.querySelector('[role="dialog"] [role="status"]')?.textContent;
async function type(text: string) {
  const el = input();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTimeAsync(150));
}
const key = (k: string, init: KeyboardEventInit = {}) => act(() => void input().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init })));
const escape = () => act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
const tabPages = () => tabsStore().getState().tabs.map((t) => t.pageId);
const activePage = () => tabsStore().getState().tabs.find((t) => t.id === tabsStore().getState().activeId)?.pageId;

function show(r: Parameters<typeof openSearch>[0], me = ME, m: typeof model | null = model) {
  act(() =>
    root.render(
      <>
        <SearchWindow model={m} meId={me} />
        <Toasts />
      </>,
    ),
  );
  act(() => openSearch(r));
}

describe('the quick find in new-tab mode (the former tab picker)', () => {
  it('with nothing typed lists the recent pages the tree holds, newest first, under "Son açılanlar", and asks the server nothing', () => {
    const recents = recentsStore(ME);
    for (const id of ['p3', 'hidden-page', 'p2']) recents.visit(id);
    show({ mode: 'new_tab' });
    expect(dialog()?.getAttribute('aria-label')).toBe('Yeni sekmede açılacak sayfa');
    expect(document.querySelector('.menu-heading')?.textContent).toBe('Son açılanlar');
    expect(titles()).toEqual(['Özel Not', 'Ekip toplantısı']);
    expect(document.activeElement).toBe(input());
    expect(search).not.toHaveBeenCalled();
  });

  it('without recent pages lists the tree’s pages; typing searches through the server; too short and no results say so', async () => {
    show({ mode: 'new_tab' }, 'someone-new');
    expect(document.querySelector('.menu-heading')).toBeNull();
    expect(titles().sort()).toEqual(['Alt not', 'Ekip Planı', 'Ekip toplantısı', 'Özel Not']);
    // The status line is there before it has anything to say (screen readers announce a change, not a mount).
    expect(status()).toBe('');
    answers.set('EKİP', { results: [hit('p1', 'Ekip Planı', { kind: 'database' }), hit('p3', 'Ekip toplantısı')], next_cursor: null, truncated: false });
    await type('EKİP');
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0]![0]).toEqual({ q: 'EKİP', sort: 'best', limit: 20 });
    expect(titles()).toEqual(['Ekip Planı', 'Ekip toplantısı']);
    // The matched word is bold, folded as the server folds it.
    expect([...document.querySelectorAll('[role="option"] strong')].map((s) => s.textContent)).toEqual(['Ekip', 'Ekip']);
    // A long title is cut like the sidebar's; the title's tooltip holds all of it.
    expect(document.querySelector('[role="option"] .search-item-title')?.getAttribute('title')).toBe('Ekip Planı');
    expect(input().getAttribute('aria-expanded')).toBe('true');
    await type('ek');
    expect(search).toHaveBeenCalledTimes(1);
    expect(status()).toBe('En az 3 harf yazın');
    expect(titles()).toEqual([]);
    await type('satırı');
    expect(search).toHaveBeenCalledTimes(2);
    expect(titles()).toEqual([]);
    expect(document.querySelector('.menu-empty')?.textContent).toBe('Sonuç yok');
    // The empty line is outside the listbox, which then holds nothing but options (axe aria-required-children).
    expect(document.querySelector('[role="listbox"] .menu-empty')).toBeNull();
    expect(document.querySelector<HTMLElement>('[role="listbox"]')?.hidden).toBe(true);
    expect(input().getAttribute('aria-expanded')).toBe('false');
  });

  it('↓ and Enter open the chosen page in a new tab after the active one and close the window', async () => {
    show({ mode: 'new_tab' });
    const before = tabPages();
    answers.set('ekip', { results: [hit('p1', 'Ekip Planı'), hit('p3', 'Ekip toplantısı')], next_cursor: null, truncated: false });
    await type('ekip');
    key('ArrowDown');
    expect(document.querySelector('[role="option"][aria-selected="true"] .search-item-title')?.textContent).toBe('Ekip toplantısı');
    key('Enter');
    expect(dialog()).toBeNull();
    expect(tabPages()).toEqual([...before, 'p3']);
    expect(activePage()).toBe('p3');
  });

  it('Escape after ⌘T leaves the empty tab; Escape after "+" opens nothing', () => {
    // "+": nothing is opened before a pick.
    show({ mode: 'new_tab' });
    const before = tabsStore().getState();
    escape();
    expect(dialog()).toBeNull();
    expect(tabsStore().getState()).toBe(before);
    // ⌘T: the empty tab comes first (Shell), the window over it; Escape keeps the tab.
    act(() => tabsStore().newTab());
    const withTab = tabPages();
    expect(withTab.at(-1)).toBeNull();
    show({ mode: 'new_tab', tabOpened: true });
    escape();
    expect(dialog()).toBeNull();
    expect(tabPages()).toEqual(withTab);
    expect(activePage()).toBeNull();
    // Enter there opens the pick in that new tab (no second tab).
    recentsStore(ME).visit('p2');
    show({ mode: 'new_tab', tabOpened: true });
    key('Enter');
    expect(tabPages()).toEqual([...withTab.slice(0, -1), 'p2']);
    expect(activePage()).toBe('p2');
  });
});

describe('the quick find', () => {
  it('a hit with parent null shows no path when the tree lacks its ancestors', async () => {
    show({ mode: 'open' });
    expect(dialog()?.getAttribute('aria-label')).toBe('Ara');
    answers.set('notlar', {
      results: [
        // In the tree: its space and ancestors.
        hit('p4', 'Alt not'),
        // A row (never in the tree) of a database the tree holds: "database › row" through the tree.
        hit('r9', 'Satır notları', { kind: 'row', parent: { id: 'p1', title: 'Ekip Planı', kind: 'database' }, hit: 'props' }),
        // A parent the tree does not hold: its title.
        hit('x1', 'Dış not', { parent: { id: 'elsewhere', title: 'Paylaşılan kök', kind: 'page' }, hit: 'body', snippet: 'karar: notlar burada' }),
        // A parent hidden from the reader, a page the tree does not hold: no path.
        hit('x2', 'Gizli kökün notları', { parent: null, space_id: null }),
      ],
      next_cursor: null,
      truncated: false,
    });
    await type('notlar');
    expect(titles()).toEqual(['Alt not', 'Satır notları', 'Dış not', 'Gizli kökün notları']);
    expect(paths()).toEqual(['Genel › Ekip toplantısı', 'Genel › Ekip Planı', 'Paylaşılan kök', '']);
    // A value hit says so; a body hit shows its snippet with the word marked.
    const options = [...document.querySelectorAll('[role="option"]')];
    expect(options[1]!.querySelector('.search-item-tag')?.textContent).toBe('Alan değeri');
    expect(options[0]!.querySelector('.search-item-tag')).toBeNull();
    expect(options[2]!.querySelector('.search-item-snippet')?.textContent).toBe('karar: notlar burada');
    expect(options[2]!.querySelector('.search-item-snippet strong')?.textContent).toBe('notlar');
    expect(options[0]!.querySelector('.search-item-date')?.textContent).toBe('3 Kas');
  });

  it('Ctrl+Enter opens in a new tab, Enter in the current one; hover moves the selection', async () => {
    show({ mode: 'open' });
    const before = tabPages();
    answers.set('kayıt', { results: [hit('k1', 'Kayıt bir'), hit('k2', 'Kayıt iki')], next_cursor: null, truncated: false });
    await type('kayıt');
    act(() => void document.querySelectorAll('[role="option"]')[1]!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })));
    expect(input().getAttribute('aria-activedescendant')).toBe('search-item-1');
    key('Enter', { ctrlKey: true });
    expect(dialog()).toBeNull();
    expect(tabPages()).toEqual([...before, 'k2']);
    expect(activePage()).toBe('k2');
    show({ mode: 'open' });
    await type('kayıt');
    key('Enter');
    expect(tabPages()).toEqual([...before, 'k1']);
    expect(activePage()).toBe('k1');
  });

  it('"Daha fazla" loads the next page; a cut answer says to narrow the search', async () => {
    show({ mode: 'open' });
    answers.set('rapor', { results: [hit('a', 'Rapor 1')], next_cursor: 'c1', truncated: true });
    await type('rapor');
    expect(document.querySelector('.search-truncated')?.textContent).toBe('Daha fazla sonuç var; aramayı daraltın.');
    const more = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Daha fazla')!;
    search.mockImplementationOnce(async () => ({ results: [hit('b', 'Rapor 2')], next_cursor: null, truncated: false }));
    await act(async () => more.click());
    expect(search.mock.calls.at(-1)![0]).toMatchObject({ q: 'rapor', cursor: 'c1' });
    expect(titles()).toEqual(['Rapor 1', 'Rapor 2']);
    expect([...document.querySelectorAll('button')].some((b) => b.textContent === 'Daha fazla')).toBe(false);
  });

  it('"Yalnız başlıklar" and a sort send the search again at once; "Filtreleri temizle" clears', async () => {
    show({ mode: 'open' });
    await type('bütçe');
    expect(search).toHaveBeenCalledTimes(1);
    const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('.search-filters button')].find((b) => b.textContent === name);
    act(() => button('Yalnız başlıklar')!.click());
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[1]![0]).toMatchObject({ q: 'bütçe', title_only: true });
    expect(button('Yalnız başlıklar')!.getAttribute('aria-pressed')).toBe('true');
    act(() => button('En iyi eşleşme')!.click());
    await act(() => vi.advanceTimersByTimeAsync(10));
    const oldest = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((i) => i.textContent === 'Oluşturulma: en eski')!;
    act(() => oldest.click());
    expect(search.mock.calls[2]![0]).toMatchObject({ q: 'bütçe', title_only: true, sort: 'created_asc' });
    act(() => button('Filtreleri temizle')!.click());
    expect(search.mock.calls[3]![0]).toEqual({ q: 'bütçe', sort: 'created_asc', limit: 20 });
    expect(button('Filtreleri temizle')).toBeUndefined();
  });
});

describe('fix round 1', () => {
  const chip = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('.search-filters button')].find((b) => b.textContent === name)!;
  const pickIn = async (title: string) => {
    act(() => chip('İçinde').click());
    await act(() => vi.advanceTimersByTimeAsync(10));
    const picker = document.querySelector<HTMLElement>('[role="dialog"][aria-label="İçinde"]')!;
    const option = [...picker.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === title)!;
    act(() => option.click());
  };
  const toastText = () => document.querySelector('.toasts')?.textContent ?? '';

  it('"İçinde" takes up to 5 pages, each a chip that removes it alone; a 6th is refused and said (I1)', async () => {
    const big = buildModel({ ...tree, pages: [...tree.pages, ...['q1', 'q2', 'q3', 'q4'].map((id) => page(id, `Sayfa ${id}`))] });
    show({ mode: 'open' }, ME, big);
    await type('bütçe');
    await pickIn('Ekip toplantısı');
    await pickIn('Alt not');
    expect(search.mock.calls.at(-1)![0]).toMatchObject({ q: 'bütçe', in: ['p3', 'p4'] });
    const chips = () => [...document.querySelectorAll('[data-testid="search-in-page"]')].map((c) => c.textContent);
    expect(chips()).toEqual(['Ekip toplantısı', 'Alt not']);
    // Picking a chosen page again changes nothing.
    const calls = search.mock.calls.length;
    await pickIn('Alt not');
    expect(search.mock.calls.length).toBe(calls);
    for (const t of ['Sayfa q1', 'Sayfa q2', 'Sayfa q3']) await pickIn(t);
    expect(search.mock.calls.at(-1)![0].in).toEqual(['p3', 'p4', 'q1', 'q2', 'q3']);
    const before = search.mock.calls.length;
    await pickIn('Sayfa q4');
    expect(search.mock.calls.length).toBe(before);
    expect(chips()).toHaveLength(5);
    expect(toastText()).toContain('En çok 5 seçebilirsiniz.');
    // The remove button of one chip: only that page leaves the filter.
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="Alt not filtresini kaldır"]')!.click());
    expect(search.mock.calls.at(-1)![0].in).toEqual(['p3', 'q1', 'q2', 'q3']);
    expect(chips()).toEqual(['Ekip toplantısı', 'Sayfa q1', 'Sayfa q2', 'Sayfa q3']);
  });

  it('an 11th person is refused and said (m8)', async () => {
    const people = Array.from({ length: 11 }, (_, i) => ({ id: `u${i}`, name: `Kişi ${i}`, email: `k${i}@x.test`, role: 'member' as const }));
    vi.spyOn(api, 'users').mockResolvedValue(people);
    show({ mode: 'open' });
    await type('bütçe');
    act(() => chip('Oluşturan').click());
    await act(() => vi.advanceTimersByTimeAsync(10));
    const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
    expect(items()).toHaveLength(11);
    for (const item of items().slice(0, 10)) act(() => item.click());
    expect(search.mock.calls.at(-1)![0].created_by).toHaveLength(10);
    const before = search.mock.calls.length;
    act(() => items()[10]!.click());
    expect(search.mock.calls.length).toBe(before);
    expect(items()[10]!.getAttribute('aria-checked')).toBe('false');
    expect(toastText()).toContain('En çok 10 seçebilirsiniz.');
  });

  it('a middle click opens the result in a new tab (m1)', async () => {
    show({ mode: 'open' });
    const before = tabPages();
    answers.set('orta', { results: [hit('m1', 'Orta tık')], next_cursor: null, truncated: false });
    await type('orta');
    act(() => void document.querySelector('[role="option"]')!.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })));
    expect(dialog()).toBeNull();
    expect(tabPages()).toEqual([...before, 'm1']);
  });

  it('Enter before the typed query’s answer waits for it and opens its first result, not the older one (m2)', async () => {
    show({ mode: 'open' });
    answers.set('eski', { results: [hit('o1', 'Eski sonuç')], next_cursor: null, truncated: false });
    answers.set('yeni', { results: [hit('n1', 'Yeni sonuç')], next_cursor: null, truncated: false });
    await type('eski');
    expect(titles()).toEqual(['Eski sonuç']);
    // Typed, and Enter at once: the older rows are still on screen during the quiet time.
    const el = input();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, 'yeni');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    key('Enter');
    expect(dialog()).not.toBeNull();
    expect(activePage()).not.toBe('o1');
    await act(() => vi.advanceTimersByTimeAsync(150));
    expect(dialog()).toBeNull();
    expect(activePage()).toBe('n1');
  });

  it('Enter, then the box cleared before the answer: nothing opens (fix round 2, N3)', async () => {
    recentsStore(ME).visit('p2');
    show({ mode: 'open' });
    const before = tabsStore().getState();
    answers.set('yeni', { results: [hit('n1', 'Yeni sonuç')], next_cursor: null, truncated: false });
    const el = input();
    const set = (v: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      });
    set('yeni');
    key('Enter');
    set('');
    await act(() => vi.advanceTimersByTimeAsync(300));
    // The recent pages show again; neither they nor the dropped query's result opened.
    expect(dialog()).not.toBeNull();
    expect(titles()).toEqual(['Özel Not']);
    expect(tabsStore().getState()).toBe(before);
    // The next query opens nothing by itself either.
    await type('yeni');
    expect(dialog()).not.toBeNull();
    expect(titles()).toEqual(['Yeni sonuç']);
  });

  it('the box takes at most 200 characters; a cut answer is announced (m4, m5)', async () => {
    show({ mode: 'open' });
    expect(input().maxLength).toBe(200);
    const live = document.querySelector('.search-truncated')!;
    expect(live.getAttribute('role')).toBe('status');
    expect(live.textContent).toBe('');
    answers.set('rapor', { results: [hit('a', 'Rapor 1')], next_cursor: null, truncated: true });
    await type('rapor');
    expect(live.textContent).toBe('Daha fazla sonuç var; aramayı daraltın.');
  });

  it('before the tree is read it still searches, with no recent pages and no "no results" for an empty box (I2)', async () => {
    recentsStore(ME).visit('p2');
    show({ mode: 'open' }, ME, null);
    expect(titles()).toEqual([]);
    expect(status()).toBe('');
    answers.set('ekip', { results: [hit('p1', 'Ekip Planı', { parent: { id: 'p0', title: 'Üst', kind: 'page' } })], next_cursor: null, truncated: false });
    await type('ekip');
    expect(titles()).toEqual(['Ekip Planı']);
    expect(paths()).toEqual(['Üst']);
  });
});

describe('the tab strip’s "+"', () => {
  it('says what it does, and before the tree is read it opens an empty tab instead of staying dead', () => {
    act(() => root.render(<Tabs model={null} />));
    const add = document.querySelector<HTMLButtonElement>('.tab-add')!;
    expect(add.getAttribute('aria-label')).toBe('Yeni sekme');
    expect(add.title).toBe('Yeni sekmede bir sayfa aç');
    expect(add.disabled).toBe(false);
    const before = tabPages().length;
    act(() => add.click());
    expect(tabPages().length).toBe(before + 1);
    expect(activePage()).toBeNull();
    expect(dialog()).toBeNull();
    // With the tree, it asks which page (the quick find in its new-tab mode); no tab yet.
    act(() =>
      root.render(
        <>
          <Tabs model={model} />
          <SearchWindow model={model} meId={ME} />
        </>,
      ),
    );
    act(() => add.click());
    expect(dialog()?.getAttribute('aria-label')).toBe('Yeni sekmede açılacak sayfa');
    expect(add.getAttribute('aria-expanded')).toBe('true');
    expect(tabPages().length).toBe(before + 1);
  });
});
