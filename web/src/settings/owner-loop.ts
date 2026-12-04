/** Calls in a row that move nothing after which `runUntilDone` stops (P8-R101). */
export const NO_PROGRESS_CALLS = 3;

/**
 * The owner's resumable actions in Settings (discard, room reset, chunk reconcile; Plan 8 Task 12):
 * `step` is called until it answers `done`, `progress` shown after each answer. NO_PROGRESS_CALLS
 * answers in a row that `moved` says moved nothing stop it with `stuck` as the error: a stuck room or
 * file shard would otherwise spend the free plan's daily requests in minutes. A `paused` answer (the
 * day's D1 budget is spent, P8-R105) ends it without an error. The server keeps its place, so pressing
 * again resumes.
 */
export async function runUntilDone<T extends { done: boolean; paused?: boolean }>(o: {
  step: () => Promise<T>;
  progress: (r: T) => void;
  moved: (r: T) => boolean;
  stuck: string;
}): Promise<T> {
  let still = 0;
  for (;;) {
    const r = await o.step();
    o.progress(r);
    if (r.done || r.paused) return r;
    still = o.moved(r) ? 0 : still + 1;
    if (still >= NO_PROGRESS_CALLS) throw new Error(o.stuck);
  }
}
