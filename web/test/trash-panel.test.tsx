// @vitest-environment jsdom
import './jsdom-editor-env';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type TrashPage } from '../src/api';
import { setLocale } from '../src/i18n';
import { TrashPanel } from '../src/shell/TrashPanel';
import { buildModel } from '../src/shell/tree-model';

// Çöp kutusu's "Kalıcı olarak sil": a confirmation that says it cannot be undone; Vazgeç (or
// Escape) keeps the page; confirming calls DELETE /api/trash/:id and takes the row out, and a
// refusal puts it back.

const model = buildModel({ teamspaces: [{ id: 'ts', name: 'Genel', icon: null, access: 'open', role: 'owner' }], pages: [], favorites: [], shared: [], epoch: 'e', seq: 0 });
const trashed = (id: string, title: string): TrashPage => ({
  id, title, parent_id: 'ts', parent_kind: 'teamspace', kind: 'page', icon: null, space_kind: 'teamspace', space_id: 'ts', trashed_at: 1,
});

let root: Root;
let anchor: HTMLButtonElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale('tr');
  document.body.replaceChildren();
  anchor = document.createElement('button');
  const host = document.createElement('div');
  document.body.append(anchor, host);
  root = createRoot(host);
  vi.spyOn(api, 'trash').mockResolvedValue([trashed('t1', 'Eski plan'), trashed('t2', 'Taslak')]);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

const titles = () => [...document.querySelectorAll('[data-testid="trash-item"] .trash-title')].map((e) => e.textContent);
const button = (within: Element | Document, name: string) =>
  [...within.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.getAttribute('aria-label') === name || b.textContent === name)!;
const confirmDialog = () => document.querySelector('[role="dialog"][aria-label="Kalıcı olarak silinsin mi?"]');
const click = async (el: HTMLElement) => act(async () => void el.click());

async function open() {
  await act(async () => root.render(<TrashPanel anchor={anchor} model={model} onClose={() => undefined} />));
  expect(titles()).toEqual(['Eski plan', 'Taslak']);
}
const deleteButtonOf = (title: string) =>
  button([...document.querySelectorAll('[data-testid="trash-item"]')].find((e) => e.textContent?.includes(title))!, 'Kalıcı olarak sil');

describe('Kalıcı olarak sil', () => {
  it('asks first, saying it cannot be undone; Vazgeç keeps the page and calls nothing', async () => {
    const purge = vi.spyOn(api, 'purgePage');
    await open();
    await click(deleteButtonOf('Eski plan'));
    const dialog = confirmDialog()!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('“Eski plan” ve altındaki her şey kalıcı olarak silinecek. Bu işlem geri alınamaz.');
    // The encrypted nightly backups keep it for up to 6 months (Plan 9, F33).
    expect(dialog.querySelector('[data-testid="purge-confirm-backups"]')?.textContent).toBe('Şifreli yedeklerde en çok 6 ay kalır; geri yükleme o geceye döner.');
    // The safe answer has the focus.
    expect(document.activeElement?.textContent).toBe('Vazgeç');
    await click(button(dialog, 'Vazgeç'));
    expect(confirmDialog()).toBeNull();
    expect(purge).not.toHaveBeenCalled();
    expect(titles()).toEqual(['Eski plan', 'Taslak']);
  });

  it('confirming deletes it for good through DELETE /api/trash/:id and takes its row out', async () => {
    const purge = vi.spyOn(api, 'purgePage').mockResolvedValue({ ok: true, pages: 1 });
    await open();
    vi.spyOn(api, 'trash').mockResolvedValue([trashed('t2', 'Taslak')]);
    await click(deleteButtonOf('Eski plan'));
    await click(button(confirmDialog()!, 'Evet, kalıcı olarak sil'));
    expect(purge).toHaveBeenCalledWith('t1');
    expect(confirmDialog()).toBeNull();
    expect(titles()).toEqual(['Taslak']);
  });

  it('a refusal (the server’s message is shown) puts the row back', async () => {
    vi.spyOn(api, 'purgePage').mockRejectedValue(new ApiError(404, 'Sayfa bulunamadı.', 'page_not_found', null, null, null, null));
    await open();
    await click(deleteButtonOf('Taslak'));
    await click(button(confirmDialog()!, 'Evet, kalıcı olarak sil'));
    expect(titles()).toEqual(['Eski plan', 'Taslak']);
  });

  it('after a refusal the list is read again: a fresher list is never replaced by the one from before', async () => {
    vi.spyOn(api, 'purgePage').mockRejectedValue(new ApiError(409, 'Sayfa aynı anda değişti; yeniden deneyin.', 'page_conflict', null, null, null, null));
    await open();
    // Meanwhile someone restored "Eski plan": the server lists only "Taslak".
    const reads = vi.spyOn(api, 'trash').mockResolvedValue([trashed('t2', 'Taslak')]);
    await click(deleteButtonOf('Taslak'));
    await click(button(confirmDialog()!, 'Evet, kalıcı olarak sil'));
    expect(reads).toHaveBeenCalled();
    expect(titles()).toEqual(['Taslak']);
  });
});

