// The load across UTC days (P8-R106). D1's daily limits reset at 00:00 UTC (03:00 Europe/Istanbul):
// a load started in the evening spends that UTC day's budget, then, instead of exiting at the
// limit, waits for the rollover and goes on with the next day's, so a ~112,000-row load fits one
// night. The ledger counts rows per UTC day, so the run after the wait starts that day from zero.
import { EXIT_BUDGET } from './budget';
import type { LoadResult } from './send';

/** After 00:00 UTC, a margin for the clocks' drift before the next day's first write. */
export const ROLLOVER_MARGIN_MS = 5 * 60_000;

/** The first moment the loader may write on the next UTC day after `now`. */
export function nextRollover(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) + ROLLOVER_MARGIN_MS;
}

/**
 * Runs `run` (one `load`) until it ends other than at the day's budget. At the budget it sleeps to the
 * next rollover and runs again (the ledger resumes every record where it stopped). `wait: false`
 * (`--no-wait`) returns the budget stop (exit 75) as before. A run that wakes on a fresh day and still
 * sends nothing before the budget stops it (a budget below one batch) returns, never loops.
 */
export async function loadWaiting(
  run: () => Promise<LoadResult>,
  o: { wait: boolean; now: () => number; sleep: (ms: number) => Promise<void>; log: (line: string) => void },
): Promise<LoadResult> {
  for (let woke = false; ; woke = true) {
    const r = await run();
    if (r.exitCode !== EXIT_BUDGET || !o.wait) return r;
    if (woke && r.sent === 0 && r.rowsWritten === 0) return r;
    const at = nextRollover(o.now());
    o.log(`Günlük D1 bütçesi doldu; ${new Date(at).toISOString()} (00:00 UTC = 03:00 TSİ, +5 dk) gelince aynı çalıştırma kendiliğinden sürer. Bilgisayar uyumamalı (caffeinate -dims); durdurursanız aynı komut kaldığı yerden sürer.`);
    await o.sleep(Math.max(0, at - o.now()));
  }
}
