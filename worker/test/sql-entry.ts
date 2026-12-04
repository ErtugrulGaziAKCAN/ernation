/**
 * The tests' `ernation-sql` Worker (review round 4 S1): the production SqlRunner (src/sql/runner.ts)
 * with two test-only RPCs, `diagnostics` and `configure`. Only worker/vitest.config.ts bundles this
 * entry; the deployed script (src/sql/index.ts) has neither method, and no variable adds them.
 */
import { SqlRunner as ProductionSqlRunner, sqlInternals } from '../src/sql/runner';

/** What the tests read of the isolate. */
export type SqlDiagnostics = {
  loads: number;
  lastRunMs: number;
  columnReads: number;
  overrideObjects: number;
  overrideBytes: number;
  cachedKeys: string[];
  memoryBytes: number;
  databaseSize: number;
  storedTables: string[];
};

/**
 * What the tests may change, between statements. `zeroMalloc` (S2) makes the current instance's
 * malloc answer 0: `'malloc'` every `_malloc`, `'string'` every `stringToNewUTF8`, `'result'`
 * `_malloc` of more than 8 bytes (a result buffer, not prepare's 4-byte pointer); null restores it.
 */
export type SqlTestConfig = {
  progress?: number;
  version?: string;
  recycleBytes?: number;
  dropEngine?: boolean;
  clearTables?: boolean;
  failNextInstantiate?: boolean;
  zeroMalloc?: 'malloc' | 'string' | 'result' | null;
};

type Patchable = { _malloc(n: number): number; stringToNewUTF8(s: string): number };
const originals = new WeakMap<Patchable, Patchable>();

export class SqlRunner extends ProductionSqlRunner {
  async diagnostics(): Promise<SqlDiagnostics> {
    const { stats } = sqlInternals;
    const stored = this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE name NOT LIKE '\\_%' ESCAPE '\\'").toArray();
    return {
      loads: sqlInternals.loads(), lastRunMs: stats.lastRunMs, columnReads: stats.columnReads, overrideObjects: stats.overrideObjects,
      overrideBytes: stats.overrideBytes, cachedKeys: sqlInternals.cachedKeys(), memoryBytes: await sqlInternals.memoryBytes(),
      databaseSize: this.ctx.storage.sql.databaseSize, storedTables: stored.map((r) => r.name),
    };
  }

  async configure(c: SqlTestConfig): Promise<void> {
    await sqlInternals.exclusive(async () => {
      const { layout, limits, hooks } = sqlInternals;
      if (c.progress !== undefined) layout.progress = c.progress;
      if (c.version !== undefined) layout.version = c.version;
      if (c.recycleBytes !== undefined) limits.recycleBytes = c.recycleBytes;
      if (c.failNextInstantiate) hooks.failNextInstantiate = true;
      if (c.clearTables) sqlInternals.clearTables();
      if (c.dropEngine) sqlInternals.dropEngine();
      if (c.zeroMalloc !== undefined) {
        const sql = (await sqlInternals.engine()) as Patchable | null;
        if (!sql) throw new Error('test: no instance loaded');
        const real = originals.get(sql) ?? { _malloc: sql._malloc, stringToNewUTF8: sql.stringToNewUTF8 };
        originals.set(sql, real);
        sql._malloc = c.zeroMalloc === 'malloc' ? () => 0 : c.zeroMalloc === 'result' ? (n) => (n > 8 ? 0 : real._malloc(n)) : real._malloc;
        sql.stringToNewUTF8 = c.zeroMalloc === 'string' ? () => 0 : real.stringToNewUTF8;
      }
    });
  }
}

export default {
  fetch: () => new Response('Not found', { status: 404 }),
} satisfies ExportedHandler;
