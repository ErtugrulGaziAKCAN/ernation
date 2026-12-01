import type { FullView, Schema } from '@ernation/shared';
import { useMemo } from 'react';
import { api, type DbRow } from '../../api';
import { mediaSrc } from '../../editor/media-url';
import { coverImage, coverStyle } from '../../page/covers';
import { createPreviewLoader, usePreviewLoader, type PreviewLoader } from '../board/card-preview';

// What a gallery card shows above its title (Plan 5 Task 12, F12, the view's "Kart önizlemesi"):
// - "Sayfa kapağı": the row page's cover (`row.cover`): an uploaded image through /api/files (the
//   Worker checks the reader's access to that file's page), an https image, or a colour or gradient;
// - "Dosyalar ve medya": the first image of the row's own files value (`files_property`, null = the
//   first files property), a PDF or another file skipped; only /api/files addresses and https;
// - "Sayfa içeriği": the page's first blocks, from one batched POST /api/pages/previews per window
//   of cards (Task 6's endpoint and loader, `useCardPreviews`), which answers only the pages the
//   reader may see;
// - "Yok": nothing.

export type PreviewSource = { kind: 'image'; url: string } | { kind: 'fill'; background: string } | { kind: 'content'; pageId: string } | null;

const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
/** A last path part with an extension (a file that names its type). */
const EXTENSION = /\.[a-z0-9]{1,8}$/i;

/**
 * A file value that may be an image: its name or address says so, or an https address names no
 * type at all (a CDN link, review M7: tried; the card hides an image that does not load).
 */
function isImage(f: { name: string; url: string }): boolean {
  const path = f.url.split(/[?#]/)[0] ?? '';
  if (IMAGE.test(f.name) || IMAGE.test(path)) return true;
  if (!f.url.startsWith('https://')) return false;
  const last = path.split('/').at(-1) ?? '';
  return !EXTENSION.test(f.name) && !EXTENSION.test(last);
}

export function galleryPreviewSrc(row: DbRow, settings: Pick<FullView['gallery'], 'preview' | 'files_property'>, schema: Pick<Schema, 'properties'>): PreviewSource {
  switch (settings.preview) {
    case 'cover': {
      const cover = row.cover;
      if (!cover) return null;
      const url = coverImage(cover);
      if (url) return { kind: 'image', url };
      return /^(color|gradient):/.test(cover) ? { kind: 'fill', background: coverStyle(cover) } : null;
    }
    case 'files': {
      const prop = settings.files_property
        ? schema.properties.find((p) => p.id === settings.files_property && p.type === 'files')
        : schema.properties.find((p) => p.type === 'files');
      const value = prop ? row.values[prop.id] : null;
      if (!Array.isArray(value)) return null;
      for (const f of value) {
        if (!f || typeof f !== 'object' || typeof f.name !== 'string' || typeof f.url !== 'string') continue;
        const url = mediaSrc(f.url);
        if (url && isImage(f)) return { kind: 'image', url };
      }
      return null;
    }
    case 'content':
      return { kind: 'content', pageId: row.id };
    default:
      return null;
  }
}

/**
 * The gallery's content previews (P5-R74): Task 6's loader over Task 6's POST /api/pages/previews,
 * the same as the board's. One batched call per window of cards (≤ 50 ids, the endpoint's byte caps),
 * read again only when the row's edit time moves (once more shortly after a write, the loader's
 * recheck); a page the answer leaves out previews as empty. The loader keeps no timer or listener
 * of its own beyond a call in flight, so React StrictMode's effect replay leaves it working (review
 * I2): it is made once per mount and redraws the gallery on every answer.
 */
export function useCardPreviews(fetch: (ids: string[]) => Promise<{ id: string; edited_at?: number; blocks: unknown[] }[]> = api.pagePreviews): PreviewLoader {
  const loader = useMemo(() => createPreviewLoader({ fetch }), [fetch]);
  usePreviewLoader(loader);
  return loader;
}
