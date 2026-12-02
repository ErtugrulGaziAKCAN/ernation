import type { PropertyDef, Schema } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import type { DbRow } from '../src/api';
import { galleryPreviewSrc } from '../src/database/gallery/gallery-preview';

// The gallery's card previews (Plan 5 Task 12, F12): what a card shows above its title, and one
// batched previews request for the cards of a window.

const P = '11111111-1111-4111-8111-111111111111';
const F = '22222222-2222-4222-8222-222222222222';
const files = (id: string, name: string): PropertyDef => ({ id, name, type: 'files', config: {} }) as PropertyDef;
const schema = { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} } as PropertyDef, files('ek', 'Ekler'), files('foto', 'Fotoğraf')] } as Schema;
const row = (over: Partial<DbRow> = {}): DbRow => ({ id: P, title: 'Kart', icon: null, values: {}, edited_at: 5, ...over }) as DbRow;

describe('galleryPreviewSrc', () => {
  it('cover mode uses row.cover: an uploaded or https image, a colour or gradient fill, nothing without one', () => {
    const s = { preview: 'cover', files_property: null } as const;
    expect(galleryPreviewSrc(row({ cover: `file:${P}/${F}` }), s, schema)).toEqual({ kind: 'image', url: `/api/files/${P}/${F}` });
    expect(galleryPreviewSrc(row({ cover: 'url:https://ornek.test/a.png' }), s, schema)).toEqual({ kind: 'image', url: 'https://ornek.test/a.png' });
    expect(galleryPreviewSrc(row({ cover: 'color:blue' }), s, schema)).toEqual({ kind: 'fill', background: 'var(--blue-bg3)' });
    expect(galleryPreviewSrc(row({ cover: 'url:http://ornek.test/a.png' }), s, schema)).toBeNull();
    expect(galleryPreviewSrc(row({ cover: null }), s, schema)).toBeNull();
  });

  it('files mode uses the first image of files_property, skipping a PDF; null = the first files property', () => {
    const value = [
      { name: 'taslak.pdf', url: `/api/files/${P}/${F}` },
      { name: 'yerel.png', url: 'http://ornek.test/yerel.png' },
      { name: 'foto.JPG', url: `/api/files/${P}/${P}` },
    ];
    const r = row({ values: { ek: value, foto: [{ name: 'b.webp', url: 'https://ornek.test/b.webp' }] } });
    expect(galleryPreviewSrc(r, { preview: 'files', files_property: null }, schema)).toEqual({ kind: 'image', url: `/api/files/${P}/${P}` });
    expect(galleryPreviewSrc(r, { preview: 'files', files_property: 'foto' }, schema)).toEqual({ kind: 'image', url: 'https://ornek.test/b.webp' });
    expect(galleryPreviewSrc(row({ values: { ek: [{ name: 'a.pdf', url: 'https://ornek.test/a.pdf' }] } }), { preview: 'files', files_property: null }, schema)).toBeNull();
    // An https address without an extension may be an image (a CDN link): tried, and hidden if it is not one (review M7).
    expect(galleryPreviewSrc(row({ values: { ek: [{ name: 'kapak', url: 'https://cdn.ornek.test/i/8f3a' }] } }), { preview: 'files', files_property: null }, schema)).toEqual({ kind: 'image', url: 'https://cdn.ornek.test/i/8f3a' });
    expect(galleryPreviewSrc(row({ values: { ek: [{ name: 'notlar.txt', url: 'https://cdn.ornek.test/notlar.txt' }] } }), { preview: 'files', files_property: null }, schema)).toBeNull();
    // A masked or odd value shows nothing.
    expect(galleryPreviewSrc(row({ values: { ek: { restricted: true } } }), { preview: 'files', files_property: null }, schema)).toBeNull();
  });

  it('none returns null; content names the page', () => {
    expect(galleryPreviewSrc(row({ cover: 'color:red' }), { preview: 'none', files_property: null }, schema)).toBeNull();
    expect(galleryPreviewSrc(row(), { preview: 'content', files_property: null }, schema)).toEqual({ kind: 'content', pageId: P });
  });
});
