// @vitest-environment jsdom
import './jsdom-editor-env';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, retryAfterOf } from '../src/api';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';

// A database's version history in the web app (Plan 4 Task 11, P4-R79 M3 and M7): the refusals of
// a restore and of a type change in the user's words, Retry-After read in both of its forms, and
// a preview that answers late never replaces the version chosen after it.

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const calls = new Map<string, ReturnType<typeof deferred<unknown>>>();
vi.mock('../src/ui/toast', () => ({ toast: () => undefined, Toasts: () => null }));
vi.mock('../src/api', async (orig) => {
  const real = (await orig()) as typeof import('../src/api');
  return {
    ...real,
    api: {
      ...real.api,
      dbHistory: async () => ({
        versions: [
          { id: 'vB', at: Date.UTC(2026, 11, 1, 10), actors: [{ id: 'u', name: 'Ayşe' }], kind: 'auto', restored_from: null, restored_from_at: null },
          { id: 'vA', at: Date.UTC(2026, 11, 1, 9), actors: [], kind: 'auto', restored_from: null, restored_from_at: null },
        ],
        next: null,
      }),
      dbVersion: (_db: string, vid: string) => {
        const d = deferred<unknown>();
        calls.set(vid, d);
        return d.promise;
      },
    },
  };
});

const { DatabaseHistory, restoreError } = await import('../src/database/DatabaseHistory');

describe('refusals in the user’s words (M7)', () => {
  it('a restore over rows the restorer cannot edit names the property (P4-R72)', () => {
    const e = new ApiError(409, 'x', 'conversion_restricted', { property: 'Durum' });
    expect(restoreError(e, tr)).toBe('Bu sürümde “Durum” alanının türü başka; düzenleyemediğiniz satırlar olduğu için geri yüklenemez.');
    expect(restoreError(e, en)).toBe('This version gives “Durum” another type; it can’t be restored while some rows aren’t yours to edit.');
  });

  it('the hourly limit gives the minutes Retry-After asks for, rounded up', () => {
    const e = new ApiError(429, 'x', 'restore_limited', { max: 10 }, null, null, 125);
    expect(restoreError(e, tr)).toBe('Bu veritabanını bir saatte en çok 10 kez geri yükleyebilirsiniz; 3 dakika sonra yeniden deneyin.');
    expect(restoreError(new ApiError(429, 'x', 'restore_limited', { max: 10 }, null, null, 20), en)).toBe(
      'You can restore this database at most 10 times an hour; try again in 1 minute.',
    );
    expect(restoreError(new ApiError(429, 'x', 'restore_limited', { max: 10 }, null, null, 600), en)).toBe(
      'You can restore this database at most 10 times an hour; try again in 10 minutes.',
    );
  });

  it('a locked database says so; a type change into options over hidden rows names the property', async () => {
    const { errorText } = await import('../src/i18n');
    expect(restoreError(new ApiError(409, 'x', 'page_locked'), tr)).toBe(tr.errors.page_locked);
    expect(errorText(new ApiError(409, 'x', 'conversion_restricted', { property: 'Renk' }), tr)).toBe(
      '“Renk” seçenekli bir türe dönüştürülemez: göremediğiniz satırlara, veritabanlarına ya da kişilere uzanıyor.',
    );
  });

  it('Retry-After in seconds or as a date', () => {
    expect(retryAfterOf('120')).toBe(120);
    expect(retryAfterOf(null)).toBeNull();
    expect(retryAfterOf('soon')).toBeNull();
    const at = new Date(Date.now() + 90_000).toUTCString();
    expect(retryAfterOf(at)).toBeGreaterThanOrEqual(88);
    expect(retryAfterOf(new Date(Date.now() - 5000).toUTCString())).toBe(0);
  });
});

describe('DatabaseHistory', () => {
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.replaceChildren();
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => act(() => root.unmount()));

  it('a preview that answers after a later choice is dropped (M3)', async () => {
    const onPreview = vi.fn();
    await act(async () => root.render(<DatabaseHistory dbId="db" onPreview={onPreview} onRestored={() => {}} onClose={() => {}} />));
    const rows = [...document.querySelectorAll<HTMLButtonElement>('.history-row')];
    expect(rows).toHaveLength(2);
    await act(async () => rows[1]!.click()); // vA
    await act(async () => rows[0]!.click()); // vB
    const v = (title: string) => ({ schema: { properties: [], sub_items: null }, views: [], rows: [{ id: 'r', title }], row_count: 1 });
    await act(async () => calls.get('vB')!.resolve(v('B')));
    await act(async () => calls.get('vA')!.resolve(v('A')));
    const shown = onPreview.mock.calls.filter((c) => c[0] !== null).map((c) => c[0].rows[0].title);
    expect(shown).toEqual(['B']);
    expect(document.querySelector('.history-row.selected')).toBe(rows[0]);
  });
});
