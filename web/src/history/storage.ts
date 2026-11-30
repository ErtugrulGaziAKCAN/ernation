import type { VersionError, VersionResult, VersionSnapshot, VersionStorage } from '@blocknote/core/extensions';
import * as Y from 'yjs';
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
/** How long a restore waits for the room's restored state to reach the live document before it reports done anyway. */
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

/**
 * A failure as the controller's kinds, with the server's error `code` kept on it (the controller
 * hands the object back unchanged), so the panel says what happened: a 409 is `page_locked` as
 * well as a conflict. The panel reads it with `errorCode`.
 */
export type HistoryError = VersionError & { code?: string; params?: Record<string, unknown> };

/** The server's error code (and the numbers its text is filled with) a failed history call carried, if any. */
export const errorCode = (error: VersionError): { code?: string; params?: Record<string, unknown> } => error as HistoryError;

function failure(status: number, code: string | undefined, params: Record<string, unknown> | undefined): VersionError {
  if (status === 401) setUnauthorized();
  const kind: VersionError =
    status === 403 ? { type: 'forbidden' } : status === 404 ? { type: 'not-found' } : status === 409 ? { type: 'conflict' } : { type: 'server', status };
  return (code ? { ...kind, code, ...(params ? { params } : {}) } : kind) as VersionError;
}

async function call(url: string, init: RequestInit): Promise<VersionResult<Response>> {
  let res: Response;
  try {
    res = await fetch(url, { credentials: 'same-origin', ...init });
  } catch (e) {
    if (init.signal?.aborted) throw e;
    return { ok: false, error: { type: 'network' } };
  }
  if (res.ok) return { ok: true, value: res };
  let code: string | undefined;
  let params: Record<string, unknown> | undefined;
  try {
    const body = (await res.json()) as { code?: unknown; params?: unknown };
    if (typeof body.code === 'string') code = body.code;
    if (body.params && typeof body.params === 'object') params = body.params as Record<string, unknown>;
  } catch {
    // no JSON body: the status speaks
  }
  return { ok: false, error: failure(res.status, code, params) };
}

/**
 * Resolves once `doc` holds the restore's own transaction, at the latest after `ms`. Proof is the
 * room's client `state.client` reaching clock `state.clock` in `doc`, and only when that clock is
 * past what `doc` had of that client before the request (`before`): a state that proves nothing
 * (none, clock 0, a clock already held) waits the full time. Another person's update never counts.
 */
function reached(doc: Y.Doc, state: { client: number; clock: number } | null, before: Map<number, number>, ms: number): Promise<void> {
  const proves = state !== null && state.clock > (before.get(state.client) ?? 0);
  const has = () => proves && Y.getState(doc.store, state!.client) >= state!.clock;
  if (has()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      doc.off('update', check);
      resolve();
    };
    const check = () => {
      if (has()) finish();
    };
    const timer = setTimeout(finish, ms);
    doc.on('update', check);
  });
}

/**
 * `live`: the page's room document. A restore is done for the controller once the restored state
 * itself reached it ("the live document has received the restore"; the room answers which Yjs
 * client and clock that is), so closing the preview shows it. `waitMs`: the longest wait (tests).
 */
export function createHistoryStorage(pageId: string, opts: { live?: Y.Doc; waitMs?: number } = {}): VersionStorage<Uint8Array> {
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
      // What the live document had of each client before the request, so an old clock proves nothing.
      const before = opts.live ? Y.decodeStateVector(Y.encodeStateVector(opts.live)) : new Map<number, number>();
      const r = await call(`${base}/${encodeURIComponent(id)}/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!r.ok) return r;
      const body = (await r.value.json()) as { state?: { client?: unknown; clock?: unknown } | null };
      const s = body.state;
      const state = s && typeof s.client === 'number' && typeof s.clock === 'number' ? { client: s.client, clock: s.clock } : null;
      if (opts.live) await reached(opts.live, state, before, opts.waitMs ?? LIVE_WAIT_MS);
      return { ok: true, value: undefined };
    },
  };
}
