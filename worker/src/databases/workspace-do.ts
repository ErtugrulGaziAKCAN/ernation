import { DurableObject } from 'cloudflare:workers';
import type { Schema } from '@ernation/shared';
import type { Writer } from '../changes';
import type { Env } from '../env';
import { DbCacheStore, type Ensured } from './cache';
import { Computer, workspaceZone } from './compute';
import type { DbResult } from './result';
import { createRows, reconcile, writeValues, type RowsCtx } from './rows';
import { updateSchema, type View } from './schema-ops';
import type { Caller } from './stub';

const PENDING_KEY = 'pending_recompute';
const PENDING_TRIES_KEY = 'pending_recompute_tries';
const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 15 * 60_000;
/** Failed alarm retries before the DO stops retrying; the recompute stays pending until the next schema change (P4-R61 N4). */
export const RETRY_MAX_TRIES = 8;

/**
 * The one Workspace Durable Object (spec §3, "tek"; `workspace(env)`): every database write goes
 * through it, so relation pairs, unique-ID counters, computed values and schemas are written by
 * one writer. It keeps an in-memory cache of the databases it touched (cache.ts) and computes
 * formulas and rollups at write time (compute.ts). A D1 `await` lets other calls in, so every
 * method runs inside `lock`: one promise chain, one call at a time. It keeps nothing in its own
 * storage (SQLite-backed only because the free plan has no other kind), except the databases whose
 * recompute after a schema change failed, which its alarm retries.
 */
export class Workspace extends DurableObject {
  /** The databases this instance has read; public for tests (`runInDurableObject`). */
  readonly cache: DbCacheStore;
  readonly computer: Computer;
  private readonly usersAt = { at: 0 };
  private chain: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env as never);
    this.cache = new DbCacheStore(() => this.d1);
    this.computer = new Computer(this.cache, workspaceZone(env.WORKSPACE_TZ));
  }

  /** The D1 binding, read on each use (tests swap `env` for a counting one). */
  private get d1(): D1Database {
    return (this.env as unknown as Env).DB;
  }

  private get rows(): RowsCtx {
    return { d1: this.d1, store: this.cache, computer: this.computer, usersAt: this.usersAt };
  }

  /** Runs `fn` after every call queued before it; a failure does not stop the calls after it. */
  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Brings these databases' cache entries up to date (cache.ts `ensure`); the memory budget is kept afterwards. */
  ensure(dbIds: string[]): Promise<Ensured> {
    return this.lock(async () => {
      const out = await this.cache.ensure(dbIds);
      this.cache.trim(new Set(dbIds));
      return out;
    });
  }

  /** PATCH /api/databases/:id/schema: up to 20 schema operations, all or none (schema-ops.ts); formulas and rollups follow. */
  updateSchema(by: Caller, dbId: string, ops: unknown): Promise<DbResult<{ schema: Schema; views: View[]; version: number }>> {
    return this.lock(async () => {
      let written: { id: string; schema: Schema }[] = [];
      const r = await updateSchema(this.d1, this.cache, by, dbId, ops, (w) => (written = w));
      if (!r.ok || written.length === 0) return r;
      await this.rearmPending();
      const ids = written.map((w) => w.id);
      try {
        await reconcile(this.rows, ids, by, { all: true });
      } catch (e) {
        // The schema is written; its formulas and rollups are recomputed by the alarm (P4-R60 M2).
        console.error(JSON.stringify({ event: 'DB_RECOMPUTE_PENDING', dbs: ids, error: String(e) }));
        await this.markPending(ids);
      }
      this.cache.trim(this.cache.component(ids));
      const v = this.cache.get(dbId)?.version;
      return v !== undefined && v > r.value.version ? { ok: true, value: { ...r.value, version: v } } : r;
    });
  }

  /** Databases whose recompute after a schema change failed: kept in the DO's storage and retried by the alarm. */
  private async markPending(ids: string[]): Promise<void> {
    const pending = new Set((await this.ctx.storage.get<string[]>(PENDING_KEY)) ?? []);
    for (const id of ids) pending.add(id);
    await this.ctx.storage.put(PENDING_KEY, [...pending]);
    await this.ctx.storage.put(PENDING_TRIES_KEY, 0);
    await this.ctx.storage.setAlarm(Date.now() + RETRY_FIRST_MS);
  }

  /** A schema change retries recomputes the alarm gave up on (their tries start again). */
  private async rearmPending(): Promise<void> {
    const pending = (await this.ctx.storage.get<string[]>(PENDING_KEY)) ?? [];
    const tries = (await this.ctx.storage.get<number>(PENDING_TRIES_KEY)) ?? 0;
    if (pending.length === 0 || tries < RETRY_MAX_TRIES) return;
    await this.ctx.storage.put(PENDING_TRIES_KEY, 0);
    await this.ctx.storage.setAlarm(Date.now() + RETRY_FIRST_MS);
  }

  /**
   * Retries the pending recomputes (every row of those databases); on failure again later, the wait
   * doubling up to 15 minutes, at most RETRY_MAX_TRIES times. Then it logs once and stops; the
   * recompute stays pending (the next schema change retries it, a fresh load reconciles the rows).
   */
  async alarm(): Promise<void> {
    await this.lock(async () => {
      const pending = (await this.ctx.storage.get<string[]>(PENDING_KEY)) ?? [];
      if (pending.length === 0) return;
      try {
        await reconcile(this.rows, pending, { id: 'system' }, { all: true });
        await this.ctx.storage.delete([PENDING_KEY, PENDING_TRIES_KEY]);
      } catch (e) {
        const tries = ((await this.ctx.storage.get<number>(PENDING_TRIES_KEY)) ?? 0) + 1;
        await this.ctx.storage.put(PENDING_TRIES_KEY, tries);
        if (tries >= RETRY_MAX_TRIES) {
          console.error(JSON.stringify({ event: 'DB_RECOMPUTE_GAVE_UP', dbs: pending, tries, error: String(e) }));
          return;
        }
        console.error(JSON.stringify({ event: 'DB_RECOMPUTE_RETRY', dbs: pending, tries, error: String(e) }));
        await this.ctx.storage.setAlarm(Date.now() + Math.min(RETRY_FIRST_MS * 2 ** tries, RETRY_MAX_MS));
      }
    });
  }

  /** POST /api/databases/:id/rows and POST /api/pages under a database (rows.ts `createRows`). */
  createRows(by: Caller, dbId: string, rows: unknown, opts: { pages?: boolean } = {}): Promise<DbResult<string>> {
    return this.lock(async () => {
      const r = await createRows(this.rows, by, dbId, rows, opts);
      this.cache.trim(this.cache.component([dbId]));
      return r;
    });
  }

  /** PATCH /api/pages/:id/properties (rows.ts `writeValues`). */
  writeValues(by: Caller, rowId: string, values: unknown, opts: { ifUnchangedSince?: number } = {}): Promise<DbResult<string>> {
    return this.lock(async () => {
      const r = await writeValues(this.rows, by, rowId, values, opts);
      const db = this.cache.findRow(rowId)?.db.id;
      this.cache.trim(db ? this.cache.component([db]) : new Set());
      return r;
    });
  }

  /**
   * A write bypassed the DO on a row of `dbId` (title, icon, trash, restore): bring the cache up to
   * date and recompute what read the row (P4-R4). `by`: whom the 'computed' change rows name.
   */
  touched(dbId: string, by: Writer = { id: 'system' }): Promise<void> {
    return this.lock(async () => {
      await reconcile(this.rows, [dbId], by);
      this.cache.trim(this.cache.component([dbId]));
    });
  }
}
