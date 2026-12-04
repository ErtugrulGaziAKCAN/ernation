// The daily D1 write budget and the night window (Plan 8 Task 10; F16, F30). D1 allows 100,000 rows
// written a day for the whole account; crossing it makes every D1 write in the account fail until
// 00:00 UTC. The loader counts its own `rows_written` per UTC day in the ledger and stops before a
// batch that could cross `writeBudget(config)` (`batchWriteReserve` of headroom). Settle (formulas
// and rollups) runs only in the night window, 00:00–07:00 Europe/Istanbul, unless `--settle-now`.
import { writeBudget, type MigrateConfig } from '../config';
import type { Ledger } from '../ledger';

export const EXIT_BUDGET = 75;
export const budgetMessage = (budget: number) => `Günlük D1 yazma bütçesi doldu (${budget}); 03:00'ten (TSİ) sonra aynı komutla devam edin.`;
export const SETTLE_WINDOW_MESSAGE = 'Hesaplama gece penceresinde (00:00–07:00 TSİ) çalışır.';

/** True when the next call could cross today's budget: what today wrote plus a batch's reserve. */
export function overBudget(ledger: Ledger, config: MigrateConfig): boolean {
  return ledger.day().rowsWritten + config.batchWriteReserve > writeBudget(config);
}

/** Whether `now` (epoch ms) is inside the settle window, read on the window's own clock. */
export function inSettleWindow(now: number, window: MigrateConfig['settleWindow']): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: window.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const at = `${parts.find((p) => p.type === 'hour')!.value}:${parts.find((p) => p.type === 'minute')!.value}`;
  return at >= window.from && at < window.to;
}

/**
 * D1 rows one imported page or row writes, until staging measures it (F30): Task 3's bench gave
 * about 14 with the change log; Plan 7's recent-pages index (merged into plan-08-server) adds about
 * 1.2, so 15.2.
 */
export const MEASURED_ROWS_PER_PAGE = 15.2;
/** Rows one stored file writes: the files row, its shard total, import_files and its item. */
const FILE_ROWS = 4;
/** Rows one comment thread writes (thread, comments, item), on average. */
const THREAD_ROWS = 3;

export type LoadSize = {
  /** Pages and rows (Notion's rows are pages). */
  pages: number;
  databases: number;
  files: number;
  threads?: number;
  /** Pages and rows holding files: each is written twice (once without its files, P8-R89). */
  fileHolders?: number;
  /** Objects the extract read; each may become an `import_items` row (an upper bound). */
  objects?: number;
};

/**
 * F30's estimate: `(pages + rows) × measured_per_page` (databases at the same rate, and the second
 * write of each page holding files) + settle rows (every row's computed values once) + threads +
 * files + import_items.
 */
export function estimateLoadWrites(s: LoadSize, config: MigrateConfig): { perPage: number; total: number } {
  const perPage = config.measuredRowsPerPage ?? MEASURED_ROWS_PER_PAGE;
  const items = s.objects ?? s.pages + s.databases + s.files + (s.threads ?? 0);
  const holders = s.fileHolders ?? s.files;
  const total = Math.ceil((s.pages + s.databases + holders) * perPage + s.pages + (s.threads ?? 0) * THREAD_ROWS + s.files * FILE_ROWS + items);
  return { perPage, total };
}

/** How `total` rows spread over load days under today's budget, each day keeping `batchWriteReserve` free. */
export function planDays(total: number, config: MigrateConfig): { budget: number; days: number; perDay: number[] } {
  const budget = writeBudget(config);
  const daily = Math.max(1, budget - config.batchWriteReserve);
  const perDay: number[] = [];
  for (let left = total; left > 0; left -= daily) perDay.push(Math.min(daily, left));
  return { budget, days: perDay.length, perDay };
}
