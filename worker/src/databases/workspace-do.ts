import { DurableObject } from 'cloudflare:workers';
import type { Schema } from '@ernation/shared';
import type { Env } from '../env';
import { DbCacheStore } from './cache';
import type { DbResult } from './result';
import { updateSchema, type View } from './schema-ops';
import type { Caller } from './stub';

/**
 * The one Workspace Durable Object (spec §3, "tek"; `workspace(env)`): every database write goes
 * through it, so relation pairs, unique-ID counters, computed values and schemas are written by
 * one writer. It keeps an in-memory cache of the databases it touched (cache.ts). A D1 `await`
 * lets other calls in, so every method runs inside `lock`: one promise chain, one call at a time.
 * It keeps nothing in its own storage (SQLite-backed only because the free plan has no other kind).
 */
export class Workspace extends DurableObject {
  /** The databases this instance has read; public for tests (`runInDurableObject`). */
  readonly cache: DbCacheStore;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env as never);
    this.cache = new DbCacheStore(() => this.d1);
  }

  /** The D1 binding, read on each use (tests swap `env` for a counting one). */
  private get d1(): D1Database {
    return (this.env as unknown as Env).DB;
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

  /** Brings these databases' cache entries up to date (cache.ts `ensure`). */
  ensure(dbIds: string[]): Promise<{ changed: Map<string, Set<string>> }> {
    return this.lock(() => this.cache.ensure(dbIds));
  }

  /** PATCH /api/databases/:id/schema: up to 20 schema operations, all or none (schema-ops.ts). */
  updateSchema(by: Caller, dbId: string, ops: unknown): Promise<DbResult<{ schema: Schema; views: View[]; version: number }>> {
    return this.lock(() => updateSchema(this.d1, this.cache, by, dbId, ops));
  }
}
