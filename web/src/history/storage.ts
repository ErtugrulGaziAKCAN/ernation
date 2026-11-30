import type { VersionError, VersionResult, VersionSnapshot, VersionStorage } from '@blocknote/core/extensions';
import type * as Y from 'yjs';
import { setUnauthorized } from '../api';

// A page's version history for BlockNote's versioning controller (YjsVersioningExtension, Plan 3
// Task 10): the page room's snapshots (GET /api/pages/:id/history, newest first, 20 a page), one
// version's Yjs update and its restore. Versions are made by the room only (every 10 minutes while
// people edit and 2 minutes after the last edit), so there is no create, rename or remove.

/** One row of GET /api/pages/:id/history. */
export type HistoryRow = {
  id: string;
  at: number;
  actors: { id: string; name: string }[];
  kind: 'auto' | 'restore';
  restored_from: string | null;
  /** The restored version's time; null when it is not a restore, or thinning removed that version. */
  restored_from_at: number | null;
};

/** What the panel shows besides BlockNote's own fields (VersionSnapshot.metadata). */
export type HistoryMeta = { actors: { id: string; name: string }[]; kind: 'auto' | 'restore' };

const PAGE_SIZE = 20;
/** How long a restore waits for the room's update to reach the live document before it reports done anyway. */
const LIVE_WAIT_MS = 5000;

/** A row as the controller lists it: `by` the editors' ids, their names in `metadata`. */
export function toSnapshot(row: HistoryRow): VersionSnapshot {
  return {
    id: row.id,
    createdAt: row.at,
    by: row.actors.map((a) => a.id),
    ...(row.restored_from !== null && row.restored_from_at !== null ? { restoredFrom: { id: row.restored_from, createdAt: row.restored_from_at } } : {}),
    metadata: { actors: row.actors, kind: row.kind } satisfies HistoryMeta,
  };
}

/** An HTTP status as the controller's failure kinds. */
function failure(status: number): VersionError {
  if (status === 401) setUnauthorized();
  if (status === 403) return { type: 'forbidden' };
  if (status === 404) return { type: 'not-found' };
  if (status === 409) return { type: 'conflict' };
  return { type: 'server', status };
}

async function call(url: string, init: RequestInit): Promise<VersionResult<Response>> {
  let res: Response;
  try {
    res = await fetch(url, { credentials: 'same-origin', ...init });
  } catch (e) {
    if (init.signal?.aborted) throw e;
    return { ok: false, error: { type: 'network' } };
  }
  return res.ok ? { ok: true, value: res } : { ok: false, error: failure(res.status) };
}

/** Resolves on the next update of `doc` (the room's restore arriving), at the latest after `ms`. */
function nextUpdate(doc: Y.Doc, ms: number): { done: Promise<void>; cancel(): void } {
  let cancel = () => {};
  const done = new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      doc.off('update', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    doc.on('update', finish);
    cancel = finish;
  });
  return { done, cancel };
}

/**
 * `live`: the page's room document. A restore is done for the controller once the room's update
 * reached it ("the live document has received the restore"), so closing the preview shows it.
 */
export function createHistoryStorage(pageId: string, opts: { live?: Y.Doc } = {}): VersionStorage<Uint8Array> {
  const base = `/api/pages/${pageId}/history`;
  let reachedBeginning = false;
  return {
    get historyIncludesBeginning() {
      return reachedBeginning;
    },
    async list(signal, cursor) {
      const r = await call(`${base}?limit=${PAGE_SIZE}${cursor !== undefined ? `&before=${encodeURIComponent(cursor)}` : ''}`, { signal });
      if (!r.ok) return r;
      const body = (await r.value.json()) as { versions: HistoryRow[]; next: number | null };
      if (body.next === null) reachedBeginning = true;
      return {
        ok: true,
        value: { snapshots: body.versions.map(toSnapshot), ...(body.next !== null ? { nextCursor: String(body.next) } : {}) },
      };
    },
    async getContent(id, signal) {
      const r = await call(`${base}/${encodeURIComponent(id)}`, { signal });
      if (!r.ok) return r;
      return { ok: true, value: new Uint8Array(await r.value.arrayBuffer()) };
    },
    async restore(id) {
      const wait = opts.live ? nextUpdate(opts.live, LIVE_WAIT_MS) : null;
      const r = await call(`${base}/${encodeURIComponent(id)}/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!r.ok) {
        wait?.cancel();
        return r;
      }
      await wait?.done;
      return { ok: true, value: undefined };
    },
  };
}
