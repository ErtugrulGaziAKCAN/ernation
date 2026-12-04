// @vitest-environment jsdom
import './jsdom-editor-env';
import type { Block, PropertyDef } from '@ernation/shared';
import { act, StrictMode, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbRow } from '../src/api';

// A gallery card (Plan 5 Task 12, fix round 1): its content preview masks pages out of reach as the
// editor does (review I3, P5-R19), every card has an accessible name and is a link (I6, M6), column
// lists and numbered lists read as the page does (M5, M9), and the previews cache lives through
// React StrictMode's effect replay (I2).

const VISIBLE = '33333333-3333-4333-8333-333333333333';
const HIDDEN = '44444444-4444-4444-8444-444444444444';
vi.mock('../src/shell/tree-store', () => ({
  useTree: () => ({ model: { byId: new Map([[VISIBLE, { id: VISIBLE, title: 'Görünen sayfa', icon: null }]]) } }),
}));
vi.mock('../src/ui/toast', () => ({ toast: () => undefined, Toasts: () => null }));

const { GalleryCard } = await import('../src/database/gallery/GalleryCard');
const { useCardPreviews } = await import('../src/database/gallery/gallery-preview');
const { api } = await import('../src/api');
const { useCellCtx } = await import('../src/database/DatabaseView');
const { messages } = await import('../src/i18n');

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const text = (t: string) => [{ type: 'text', text: t, styles: {} }];
const para = (id: string, content: unknown[]): Block => ({ id, type: 'paragraph', props: {}, content, children: [] }) as Block;
const mention = (id: string, label: string) => ({ type: 'mention', props: { kind: 'page', id, label, date: '' } });
const row = { id: '11111111-1111-4111-8111-111111111111', title: 'Kart', icon: null, values: {}, edited_at: 1, level: 'view', locked: false } as unknown as DbRow;

function Card(props: { blocks: Block[]; showTitle?: boolean }) {
  const ctx = useCellCtx();
  return (
    <GalleryCard
      row={row}
      itemKey="k"
      href="/p/kart"
      properties={[] as PropertyDef[]}
      ctx={ctx}
      showTitle={props.showTitle ?? true}
      previewHeight={300}
      height={360}
      source={{ kind: 'content', pageId: row.id }}
      blocks={props.blocks}
      fit={false}
      dragging={false}
      drop={null}
      movable={false}
      onOpen={() => undefined}
      onKeyDown={() => undefined}
    />
  );
}

describe('GalleryCard content preview', () => {
  it('masks a page mention, a page link and a subpage out of reach; their stored labels never show (review I3, P5b-R46: the route omits them)', async () => {
    const titles = vi.spyOn(api, 'pageTitles').mockResolvedValue([]);
    const blocks: Block[] = [
      para('m1', [...text('Bkz. '), mention(HIDDEN, 'GİZLİ-ETİKET-1'), ...text(' ve '), mention(VISIBLE, 'eski ad')]),
      { id: 'l1', type: 'pageLink', props: { pageId: HIDDEN, label: 'GİZLİ-ETİKET-2' }, children: [] } as unknown as Block,
      { id: 's1', type: 'subpage', props: { pageId: HIDDEN, label: 'GİZLİ-ETİKET-3' }, children: [] } as unknown as Block,
      { id: 's2', type: 'subpage', props: { pageId: VISIBLE, label: 'eski alt' }, children: [] } as unknown as Block,
    ];
    act(() => root.render(<Card blocks={blocks} />));
    const preview = host.querySelector('[data-testid="gallery-content"]')!;
    expect(preview.textContent).not.toMatch(/GİZLİ-ETİKET/);
    // Until the route answers an id the tree lacks, "…"; the tree's own page needs no ask.
    expect(preview.querySelectorAll('.gallery-content-missing')).toHaveLength(0);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(titles).toHaveBeenCalledTimes(1);
    expect(titles.mock.calls[0]![0]).toEqual([HIDDEN]);
    titles.mockRestore();
    expect(host.textContent).not.toMatch(/GİZLİ-ETİKET/);
    expect(preview.querySelectorAll('.gallery-content-missing')).toHaveLength(3);
    expect(preview.textContent).toContain(messages().editor.pageUnavailable);
    // A page the reader can see shows its live title, never the stored label.
    expect(preview.textContent).toContain('Görünen sayfa');
    expect(preview.textContent).not.toContain('eski ad');
    expect(preview.textContent).not.toContain('eski alt');
  });

  it('reads a column list as its columns’ blocks and numbers a numbered list (review M5, M9)', () => {
    const columns = {
      id: 'c', type: 'columnList', props: {}, children: [
        { id: 'c1', type: 'column', props: {}, children: [para('p1', text('Sol sütun'))] },
        { id: 'c2', type: 'column', props: {}, children: [para('p2', text('Sağ sütun'))] },
      ],
    } as unknown as Block;
    const n = (id: string, t: string) => ({ id, type: 'numberedListItem', props: {}, content: text(t), children: [] }) as unknown as Block;
    act(() => root.render(<Card blocks={[columns, n('n1', 'Bir'), n('n2', 'İki'), para('x', text('Ara')), n('n3', 'Yeniden')]} />));
    const lines = [...host.querySelectorAll('.gallery-content-line')].map((l) => l.textContent);
    expect(lines).toEqual(['Sol sütun', 'Sağ sütun', '1. Bir', '2. İki', 'Ara', '1. Yeniden']);
  });

  it('is a named link to the page, also with its name hidden (review I6, M6)', () => {
    act(() => root.render(<Card blocks={[]} showTitle={false} />));
    const link = host.querySelector('a[data-testid="gallery-card"]')!;
    expect(link.getAttribute('href')).toBe('/p/kart');
    expect(link.getAttribute('aria-label')).toBe('Kart');
    expect(link.closest('[role="listitem"]')).not.toBeNull();
  });
});

describe('useCardPreviews', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('asks the shared POST /api/pages/previews (Task 6’s endpoint, P5-R74) once for a window, also under StrictMode (review I2)', async () => {
    const fetch = vi.spyOn(api, 'pagePreviews').mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, edited_at: 1, blocks: [para(id, text(id))] })));
    let shown: unknown[] | undefined;
    function Probe() {
      const loader = useCardPreviews();
      useEffect(() => {
        loader.want('a', 1);
        loader.want('b', 1);
      }, [loader]);
      shown = loader.get('a');
      return null;
    }
    act(() => root.render(<StrictMode><Probe /></StrictMode>));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toEqual(['a', 'b']);
    expect(shown).toEqual([para('a', text('a'))]);
    // Seen again at the same edit time: nothing more is asked.
    act(() => root.render(<StrictMode><Probe /></StrictMode>));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
