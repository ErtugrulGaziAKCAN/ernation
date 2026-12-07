// @vitest-environment jsdom
import './jsdom-editor-env';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type Level, type PageDetail, type TreePage } from '../src/api';
import { setLocale } from '../src/i18n';
import { setOpenCount } from '../src/comments/comment-state';
import { loadPage } from '../src/page/page-state';
import { PhoneTopbar, phoneBack } from '../src/shell/PhoneTopbar';
import { buildModel } from '../src/shell/tree-model';
import { stubMedia } from './media-stub';

// The compact header (shell/PhoneTopbar.tsx): ☰, back and the page title, with Share, Comments, Favorite, History and the page's
// other options in the ⋯ menu (a sheet). phoneBack: the app's history, else the parent page, else Home.

const calls = vi.hoisted(() => ({ back: vi.fn(), navigate: vi.fn(), openPage: vi.fn(), canGoBack: vi.fn(() => false) }));
vi.mock('../src/router', async (original) => ({ ...(await original<object>()), back: calls.back, navigate: calls.navigate, canGoBack: calls.canGoBack }));
vi.mock('../src/shell/actions', async (original) => ({ ...(await original<object>()), openPage: calls.openPage }));

const base = {
  parent_id: 'ts',
  parent_kind: 'teamspace' as const,
  kind: 'page' as const,
  icon: null,
  position: 'a',
  space_kind: 'teamspace' as const,
  space_id: 'ts',
  level: 'edit' as Level,
};
const top: TreePage = { ...base, id: 'top', title: 'Üst sayfa' };
const child: TreePage = { ...base, id: 'child', title: 'Alt sayfa', parent_id: 'top', parent_kind: 'page', position: 'b' };
const db: TreePage = { ...base, id: 'db', title: 'Görevler', kind: 'database' };
const model = buildModel({
  teamspaces: [{ id: 'ts', name: 'Genel', icon: null, access: 'open', role: 'owner' }],
  pages: [top, child, db],
  favorites: [],
  shared: [],
  epoch: 'e',
  seq: 0,
});
const detail = (p: TreePage, level: Level): PageDetail => ({
  ...p,
  level,
  cover: null,
  locked: false,
  font: 'default',
  small_text: false,
  full_width: false,
  edited_at: 0,
  edited_by: null,
  trashed_at: null,
});

let root: Root;
let host: HTMLElement;
let restore: (() => void) | undefined;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale('tr');
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  restore = stubMedia({ phone: true });
  calls.canGoBack.mockReturnValue(false);
});
afterEach(() => {
  act(() => root.unmount());
  restore?.();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function show(page: TreePage, level: Level) {
  vi.spyOn(api, 'getPage').mockResolvedValue(detail(page, level));
  await act(() => loadPage(page.id));
  act(() => root.render(<PhoneTopbar model={model} page={page} meId="me" />));
}
const menuButton = () => document.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
const openMenu = () => act(() => void menuButton().click());
const items = () => [...document.querySelectorAll('[role="menuitem"]')].map((e) => e.textContent ?? '');

describe('phoneBack', () => {
  it('goes back when the app has history', () => {
    calls.canGoBack.mockReturnValue(true);
    phoneBack(child, model)();
    expect(calls.back).toHaveBeenCalledOnce();
    expect(calls.openPage).not.toHaveBeenCalled();
  });
  it('opens the parent page without history', () => {
    phoneBack(child, model)();
    expect(calls.openPage).toHaveBeenCalledWith('top');
    expect(calls.back).not.toHaveBeenCalled();
  });
  it('goes home for a top-level page', () => {
    phoneBack(top, model)();
    expect(calls.navigate).toHaveBeenCalledWith('/');
    expect(calls.openPage).not.toHaveBeenCalled();
  });
});

describe('PhoneTopbar', () => {
  it('shows ☰, back and the title on one line; Home has no back and no ⋯', async () => {
    await show(child, 'edit');
    const bar = document.querySelector('[data-testid="topbar"]')!;
    expect(bar.querySelector('[data-testid="drawer-button"]')).toBeTruthy();
    expect(bar.querySelector('.phone-title')!.textContent).toBe('Alt sayfa');
    expect(bar.querySelector('[aria-label="Geri"]')).toBeTruthy();
    act(() => root.render(<PhoneTopbar model={model} page={null} meId="me" />));
    expect(bar.querySelector('.phone-title')!.textContent).toBe('Ana sayfa');
    expect(bar.querySelector('[aria-label="Geri"]')).toBeNull();
    expect(bar.querySelector('button[aria-haspopup="menu"]')).toBeNull();
  });

  it('the ⋯ menu lists Share, Comments with its count, Favorite and History for an editor', async () => {
    await show(top, 'edit');
    act(() => setOpenCount('top', 3));
    openMenu();
    const list = items();
    expect(list.some((t) => t.includes('Paylaş'))).toBe(true);
    expect(list.some((t) => t.includes('Yorumlar (3)'))).toBe(true);
    expect(list.some((t) => t.includes('Favorilere ekle'))).toBe(true);
    expect(list.some((t) => t.includes('Geçmiş'))).toBe(true);
    // The menu is a sheet.
    expect(document.querySelector('.sheet-layer [role="menu"]')).toBeTruthy();
  });

  it('a reader without history rights gets no History item', async () => {
    await show(top, 'view');
    openMenu();
    expect(items().some((t) => t.includes('Geçmiş'))).toBe(false);
    expect(items().some((t) => t.includes('Paylaş'))).toBe(true);
  });

  it('a database page gets no Comments item', async () => {
    await show(db, 'edit');
    openMenu();
    expect(items().some((t) => t.includes('Yorumlar'))).toBe(false);
  });

  it('a read-only page shows the eye', async () => {
    await show(top, 'view');
    expect(document.querySelector('[data-testid="read-only-chip"]')).toBeTruthy();
  });
});
