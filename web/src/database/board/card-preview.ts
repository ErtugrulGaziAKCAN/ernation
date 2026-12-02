import type { CardPreview, FileValue, Schema } from '@ernation/shared';
import { useSyncExternalStore } from 'react';
import type { DbRow } from '../../api';
import { coverImage, coverStyle } from '../../page/covers';
import { isFileUrl } from '../../page/icons';

// What a board (or gallery) card shows above its title (Plan 5 Task 6, F12; Notion's "Kart
// önizlemesi"): the row page's cover (`row.cover`), the first image of the row's own files
// property, or the start of its body. Bodies come from one batched POST /api/pages/previews per
// window of cards coming into view (≤ 50 ids a call), kept per row and edit time: a card seen again
// at the same `edited_at` asks nothing, unless the body the answer gave is older than the row's
// last write and it was read within a minute of that write (a body saved then reaches D1 within
// its room's copy delay, moving only the body's own time, review M2): then it is asked again once,
// when seen a minute later, and never again at that row time (re-review N2). A page the reader cannot see
// is absent from the answer, so it previews as empty and nothing of it is ever shown.

export type PreviewSrc = { kind: 'image'; url: string } | { kind: 'fill'; background: string } | { kind: 'content'; pageId: string } | null;
export type PreviewSettings = { preview: CardPreview; files_property: string | null };
type PreviewRow = Pick<DbRow, 'id' | 'values'> & { cover?: string | null };

const IMAGE_NAME = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;

/** A file value's address when it is an image that may be loaded: an uploaded file, or an https address. */
function imageUrl(f: unknown): string | null {
  if (!f || typeof f !== 'object') return null;
  const { name, url } = f as Partial<FileValue>;
  if (typeof name !== 'string' || typeof url !== 'string' || !IMAGE_NAME.test(name)) return null;
  if (isFileUrl(url)) return url;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** What the card of `row` previews with these settings (`files_property` null: the schema's first files property). */
export function cardPreviewSrc(row: PreviewRow, settings: PreviewSettings, ctx: { schema: Schema }): PreviewSrc {
  switch (settings.preview) {
    case 'cover': {
      if (!row.cover) return null;
      const url = coverImage(row.cover);
      return url ? { kind: 'image', url } : { kind: 'fill', background: coverStyle(row.cover) };
    }
    case 'files': {
      const prop = settings.files_property ?? ctx.schema.properties.find((p) => p.type === 'files')?.id;
      const list = prop ? row.values[prop] : undefined;
      if (!Array.isArray(list)) return null;
      for (const f of list) {
        const url = imageUrl(f);
        if (url) return { kind: 'image', url };
      }
      return null;
    }
    case 'content':
      return { kind: 'content', pageId: row.id };
    default:
      return null;
  }
}

/** Ids one previews call names (worker MAX_PREVIEW_IDS). */
export const PREVIEW_BATCH = 50;
/**
 * How long a preview whose body is older than its row's last write is trusted: a body typed in the
 * row's page reaches D1 within its room's copy delay (ROOM_FLUSH_MS, 30 s) without moving the row's
 * time, so such a card asks again when seen after this.
 */
export const PREVIEW_RECHECK_MS = 60_000;
const FRAME_MS = 16;

export type PreviewLoader = {
  /** A card showing row `id` (edited at `editedAt`) came into view: its body is asked with the others of this frame. */
  want(id: string, editedAt: number): void;
  /** The blocks last read for `id` (an empty list: nothing to show or not visible), undefined while never read; kept while a newer read runs. */
  get(id: string): unknown[] | undefined;
  /** Sends what is waiting now and resolves when every request in flight answered. */
  flush(): Promise<void>;
  subscribe(listener: () => void): () => void;
  /** Moves with every answer (for useSyncExternalStore). */
  version(): number;
};

export function createPreviewLoader(deps: {
  /** POST /api/pages/previews: each visible page's first blocks and its body's own edit time. */
  fetch(ids: string[]): Promise<{ id: string; edited_at?: number; blocks: unknown[] }[]>;
  /** Runs the send after the cards of this frame asked (default: a 16 ms timer). */
  schedule?(fn: () => void): void;
  now?(): number;
}): PreviewLoader {
  const schedule = deps.schedule ?? ((fn) => void setTimeout(fn, FRAME_MS));
  const now = deps.now ?? Date.now;
  /** Per row: the row time asked at, the body time answered, when it was read, whether it was asked again at that row time, the blocks. */
  const cache = new Map<string, { at: number; body: number; readAt: number; rechecked: boolean; blocks: unknown[] }>();
  /** Asked or in flight, by id: the edit time asked for. */
  const asked = new Map<string, number>();
  let waiting = new Map<string, number>();
  let scheduled = false;
  const inFlight = new Set<Promise<void>>();
  const listeners = new Set<() => void>();
  let v = 0;
  const changed = () => {
    v++;
    for (const l of [...listeners]) l();
  };

  function send() {
    scheduled = false;
    const batch = [...waiting];
    waiting = new Map();
    for (let i = 0; i < batch.length; i += PREVIEW_BATCH) {
      const part = batch.slice(i, i + PREVIEW_BATCH);
      const p = deps
        .fetch(part.map(([id]) => id))
        .then((answer) => {
          const got = new Map(answer.map((x) => [x.id, x]));
          const readAt = now();
          for (const [id, at] of part) {
            if (asked.get(id) === at) asked.delete(id);
            const x = got.get(id);
            // Absent (out of reach, or gone): an empty preview, trusted as such.
            const before = cache.get(id);
            cache.set(id, {
              at,
              body: x ? (typeof x.edited_at === 'number' ? x.edited_at : at) : Infinity,
              readAt,
              rechecked: before?.at === at,
              blocks: x && Array.isArray(x.blocks) ? x.blocks : [],
            });
          }
          changed();
        })
        .catch(() => {
          // Left unread; the next time the card comes into view asks again.
          for (const [id, at] of part) if (asked.get(id) === at) asked.delete(id);
        })
        .finally(() => inFlight.delete(p));
      inFlight.add(p);
    }
  }

  return {
    want(id, editedAt) {
      const c = cache.get(id);
      if (asked.get(id) === editedAt) return;
      // Asked again at the same row time only once, and only when the first read came within a
      // minute of the row's write (its body may not have been in D1 yet): a body older than the
      // row's write is the usual case (a property changed later, or no body), not a stale one (re-review N2).
      if (c && c.at === editedAt && (c.body >= editedAt || c.rechecked || c.readAt - editedAt >= PREVIEW_RECHECK_MS || now() - c.readAt < PREVIEW_RECHECK_MS)) return;
      asked.set(id, editedAt);
      waiting.set(id, editedAt);
      if (!scheduled) {
        scheduled = true;
        schedule(send);
      }
    },
    get(id) {
      return cache.get(id)?.blocks;
    },
    async flush() {
      if (waiting.size) send();
      await Promise.all([...inFlight]);
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    version: () => v,
  };
}

/** Re-renders when the loader's answers change. */
export function usePreviewLoader(loader: PreviewLoader): number {
  return useSyncExternalStore(loader.subscribe, loader.version, loader.version);
}
