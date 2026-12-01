import type { Block, FullView, Schema } from '@ernation/shared';
import type { DbRow, PagePreview } from '../../api';
import { mediaSrc } from '../../editor/media-url';
import { coverImage, coverStyle } from '../../page/covers';

// What a gallery card shows above its title (Plan 5 Task 12, F12, the view's "Kart önizlemesi"):
// - "Sayfa kapağı": the row page's cover (`row.cover`): an uploaded image through /api/files (the
//   Worker checks the reader's access to that file's page), an https image, or a colour or gradient;
// - "Dosyalar ve medya": the first image of the row's own files value (`files_property`, null = the
//   first files property), a PDF or another file skipped; only /api/files addresses and https;
// - "Sayfa içeriği": the page's first blocks, from one batched POST /api/pages/previews per window
//   of cards (createPreviewCache), which answers only the pages the reader may see;
// - "Yok": nothing.

export type PreviewSource = { kind: 'image'; url: string } | { kind: 'fill'; background: string } | { kind: 'content'; pageId: string } | null;

const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;

/** A file value's name or address says it is an image. */
const isImage = (f: { name: string; url: string }) => IMAGE.test(f.name) || IMAGE.test(f.url.split(/[?#]/)[0] ?? '');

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

/** Ids one previews call takes (the Worker's MAX_PREVIEW_IDS). */
export const PREVIEW_BATCH = 50;
/** Cards asked for while a window settles go in one call this long after the last ask. */
export const PREVIEW_DELAY_MS = 120;
/** Previews kept (oldest dropped first). */
const PREVIEW_KEEP = 1000;

export type PreviewCache = {
  /** The cards drawn now: those without a preview for their `edited_at` are asked in the next batch. */
  want(cards: readonly { id: string; edited_at: number }[]): void;
  /** A card's blocks for `edited_at`: undefined while not read yet, [] for an empty or unseen page. */
  get(id: string, editedAt: number): Block[] | undefined;
  subscribe(listener: () => void): () => void;
  dispose(): void;
};

/**
 * Card previews read in batches: every `want` within PREVIEW_DELAY_MS goes into one POST (calls of
 * PREVIEW_BATCH ids), kept per page and `edited_at`, so a card is read again only once its page
 * changed. A page the answer leaves out (out of reach) keeps an empty preview; a failed call too, so
 * a failing server is not asked again on every scroll (the gallery reads again when opened again).
 */
export function createPreviewCache(fetch: (ids: string[]) => Promise<{ previews: PagePreview[] }>): PreviewCache {
  const kept = new Map<string, Block[]>();
  /** The `edited_at` each queued or pending page is read for. */
  const queued = new Map<string, number>();
  const pending = new Set<string>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const key = (id: string, editedAt: number) => `${id}\u0000${editedAt}`;
  const keep = (k: string, blocks: Block[]) => {
    kept.delete(k);
    kept.set(k, blocks);
    if (kept.size > PREVIEW_KEEP) kept.delete(kept.keys().next().value!);
  };
  const emit = () => {
    for (const l of [...listeners]) l();
  };
  const flush = () => {
    timer = null;
    const batch = [...queued];
    queued.clear();
    for (let i = 0; i < batch.length; i += PREVIEW_BATCH) {
      const part = batch.slice(i, i + PREVIEW_BATCH);
      for (const [id, at] of part) pending.add(key(id, at));
      void fetch(part.map(([id]) => id))
        .then(
          (r) => new Map(r.previews.map((p) => [p.id, p.blocks])),
          () => new Map<string, Block[]>(),
        )
        .then((got) => {
          for (const [id, at] of part) {
            pending.delete(key(id, at));
            keep(key(id, at), Array.isArray(got.get(id)) ? got.get(id)! : []);
          }
          if (!disposed) emit();
        });
    }
  };
  return {
    want(cards) {
      if (disposed) return;
      for (const c of cards) {
        const k = key(c.id, c.edited_at);
        if (kept.has(k) || pending.has(k)) continue;
        queued.set(c.id, c.edited_at);
      }
      if (queued.size === 0) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, PREVIEW_DELAY_MS);
    },
    get: (id, editedAt) => kept.get(key(id, editedAt)),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      listeners.clear();
    },
  };
}
