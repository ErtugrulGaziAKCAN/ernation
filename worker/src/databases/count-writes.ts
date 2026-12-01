/**
 * A D1 handle that adds up the rows written by what runs through it (`meta.rows_written` of every
 * batch and of every statement run alone). The Workspace DO counts a duplicate's writes with it
 * against the person's hourly budget (DUPLICATE_ROWS_PER_HOUR, P4-R83 I3). Statements stay the
 * real D1 objects (their methods are wrapped in place), so they still go into `batch`.
 */
export function countWrites(d1: D1Database): { db: D1Database; written: () => number } {
  let written = 0;
  const note = (r: { meta?: { rows_written?: number } } | undefined) => {
    written += r?.meta?.rows_written ?? 0;
  };
  const wrap = (s: D1PreparedStatement): D1PreparedStatement => {
    const bind = s.bind.bind(s);
    const run = s.run.bind(s);
    const all = s.all.bind(s);
    Object.assign(s, {
      bind: (...values: unknown[]) => wrap(bind(...values)),
      run: async () => {
        const r = await run();
        note(r);
        return r;
      },
      all: async () => {
        const r = await all();
        note(r);
        return r;
      },
    });
    return s;
  };
  const db = new Proxy(d1, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrap(target.prepare(sql));
      if (prop === 'batch') {
        return async (stmts: D1PreparedStatement[]) => {
          const out = await target.batch(stmts);
          for (const r of out) note(r);
          return out;
        };
      }
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { db, written: () => written };
}

const HOUR_MS = 3_600_000;

/**
 * The hourly budgets' window (imports, forms; review M5): `log` holds the last hour's entries of
 * one person, oldest first, each with the D1 rows it wrote. Null while under every limit (at most
 * `rows` rows written, fewer than `entries` entries); else when enough of them leave the hour: the
 * first entry whose leaving brings both under their limits.
 */
export function hourFreeAt(log: { at: number; rows: number }[], now: number, limits: { rows: number; entries?: number }): number | null {
  const maxEntries = limits.entries ?? Infinity;
  let rows = log.reduce((n, e) => n + e.rows, 0);
  if (log.length < maxEntries && rows < limits.rows) return null;
  for (let i = 0; i < log.length; i++) {
    rows -= log[i]!.rows;
    if (log.length - i - 1 < maxEntries && rows < limits.rows) return log[i]!.at + HOUR_MS;
  }
  return now + HOUR_MS;
}
