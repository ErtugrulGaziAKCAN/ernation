import type { PropertyDef, Schema } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import type { DbRow } from '../src/api';
import { cardPreviewSrc, createPreviewLoader } from '../src/database/board/card-preview';

// What a board card shows above its title (Plan 5 Task 6, F12): the row's cover, the first image of
// its files property, or the start of its body from one batched previews call per window of cards.

const files = (id: string) => ({ id, name: id, type: 'files', config: {} }) as unknown as PropertyDef;
const schema = { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }, files('ekler'), files('gorseller')] } as unknown as Schema;
const PAGE = '11111111-1111-4111-8111-111111111111';
const FILE = '22222222-2222-4222-8222-222222222222';

const row = (extra: Partial<DbRow & { cover: string | null }> = {}) =>
  ({
    id: 'r1', title: 'Kart', icon: null, cover: null, level: 'edit', position: 'a', parent_item: null, unique_id: null, created_at: 0, created_by: 'u',
    edited_at: 5, edited_by: 'u', props_edited_at: null, locked: false, values: {}, ...extra,
  }) as DbRow & { cover: string | null };

describe('cardPreviewSrc', () => {
  it('cover mode uses row.cover', () => {
    const s = { preview: 'cover' as const, files_property: null };
    expect(cardPreviewSrc(row({ cover: `file:${PAGE}/${FILE}` }), s, { schema })).toEqual({ kind: 'image', url: `/api/files/${PAGE}/${FILE}` });
    expect(cardPreviewSrc(row({ cover: 'url:https://ornek.test/kapak.png' }), s, { schema })).toEqual({ kind: 'image', url: 'https://ornek.test/kapak.png' });
    // A colour or gradient cover fills the preview with its background.
    expect(cardPreviewSrc(row({ cover: 'color:blue' }), s, { schema })).toEqual({ kind: 'fill', background: 'var(--blue-bg3)' });
    expect(cardPreviewSrc(row({ cover: null }), s, { schema })).toBeNull();
  });

  it('files mode uses the first image of files_property, skipping a PDF', () => {
    const values = {
      ekler: [{ name: 'not.txt', url: `/api/files/${PAGE}/${FILE}` }],
      gorseller: [
        { name: 'rapor.pdf', url: `/api/files/${PAGE}/${FILE}` },
        { name: 'foto.JPG', url: `/api/files/${PAGE}/33333333-3333-4333-8333-333333333333` },
      ],
    };
    expect(cardPreviewSrc(row({ values }), { preview: 'files', files_property: 'gorseller' }, { schema })).toEqual({
      kind: 'image', url: `/api/files/${PAGE}/33333333-3333-4333-8333-333333333333`,
    });
    // null: the first files property of the schema (here no image in it).
    expect(cardPreviewSrc(row({ values }), { preview: 'files', files_property: null }, { schema })).toBeNull();
    // An address that is neither an uploaded file nor https is never loaded.
    expect(cardPreviewSrc(row({ values: { ekler: [{ name: 'a.png', url: 'http://ornek.test/a.png' }] } }), { preview: 'files', files_property: null }, { schema })).toBeNull();
  });

  it('none returns null', () => {
    expect(cardPreviewSrc(row({ cover: `file:${PAGE}/${FILE}` }), { preview: 'none', files_property: null }, { schema })).toBeNull();
    expect(cardPreviewSrc(row(), { preview: 'content', files_property: null }, { schema })).toEqual({ kind: 'content', pageId: 'r1' });
  });

  it('content mode asks one previews batch for the visible cards', async () => {
    const asked: string[][] = [];
    const loader = createPreviewLoader({
      fetch: async (ids) => {
        asked.push(ids);
        return ids.map((id) => ({ id, blocks: [{ type: 'paragraph', content: [{ type: 'text', text: `gövde ${id}` }] }] }));
      },
      schedule: () => {},
    });
    // Three cards come into view in the same frame (the scheduled send has not run yet): one request for all three.
    for (const id of ['a', 'b', 'c']) loader.want(id, 5);
    expect(asked).toEqual([]);
    await loader.flush();
    expect(asked).toEqual([['a', 'b', 'c']]);
    expect(loader.get('b')).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: 'gövde b' }] }]);
    // Seen again at the same edit time: no request. A card edited since: only it is asked.
    loader.want('a', 5);
    loader.want('b', 9);
    await loader.flush();
    expect(asked).toEqual([['a', 'b', 'c'], ['b']]);
    // A page the reader cannot see is absent from the answer: an empty preview, never asked again at that time.
    const hidden = createPreviewLoader({ fetch: async () => [], schedule: () => {} });
    hidden.want('x', 1);
    await hidden.flush();
    expect(hidden.get('x')).toEqual([]);
    // A body saved after the row's last write (its room's copy to D1 moves only the body's time,
    // review M2): asked again when seen a minute later, not before; the old blocks show meanwhile.
    let clock = 1_000;
    const bodies: Record<string, number> = { r: 3 };
    const recheck: string[][] = [];
    const late = createPreviewLoader({ fetch: async (ids) => (recheck.push(ids), ids.map((id) => ({ id, edited_at: bodies[id]!, blocks: [{ type: 'paragraph', n: bodies[id] }] }))), schedule: () => {}, now: () => clock });
    late.want('r', 7);
    await late.flush();
    late.want('r', 7);
    await late.flush();
    expect(recheck).toEqual([['r']]);
    clock += 61_000;
    bodies.r = 9;
    late.want('r', 7);
    expect(late.get('r')).toEqual([{ type: 'paragraph', n: 3 }]);
    await late.flush();
    expect(recheck).toEqual([['r'], ['r']]);
    expect(late.get('r')).toEqual([{ type: 'paragraph', n: 9 }]);
    // Its body is now newer than the row's write: trusted, never asked again at that time.
    clock += 600_000;
    late.want('r', 7);
    await late.flush();
    expect(recheck).toHaveLength(2);
    // Re-review N2: a card whose body stays older than its row's write (a property changed after the
    // body, or no body at all) is asked again at most once per row time, however many notices
    // come; and not at all when it was first read long after that write (the body copy was in).
    const calls: string[][] = [];
    let t = 100_000;
    const steady = createPreviewLoader({ fetch: async (ids) => (calls.push(ids), ids.map((id) => ({ id, edited_at: 1, blocks: [] }))), schedule: () => {}, now: () => t });
    steady.want('fresh', t - 5_000); // read 5 s after its row's write: its body may not be in D1 yet
    steady.want('old', t - 600_000); // read 10 min after its row's write
    await steady.flush();
    for (let notice = 0; notice < 30; notice++) {
      t += 30_000;
      steady.want('fresh', 95_000);
      steady.want('old', -500_000);
      await steady.flush();
    }
    expect(calls.flat().filter((id) => id === 'fresh')).toHaveLength(2);
    expect(calls.flat().filter((id) => id === 'old')).toHaveLength(1);
    // More than 50 visible cards: one request per 50.
    const many: string[][] = [];
    const big = createPreviewLoader({ fetch: async (ids) => (many.push(ids), []), schedule: () => {} });
    for (let i = 0; i < 120; i++) big.want(`r${i}`, 1);
    await big.flush();
    expect(many.map((x) => x.length)).toEqual([50, 50, 20]);
  });
});
