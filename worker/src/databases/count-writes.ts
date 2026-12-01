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
