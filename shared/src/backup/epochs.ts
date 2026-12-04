// The two epochs a D1 rewind moves (Plan 9 Task 2, P9-R57, P9-R72). Both change only to fresh random values, never
// `+1` and never a value an earlier state held: after a Time Travel rewind a counter would land on a value
// that device copies made after the rewound moment already carry.

/** `meta.epoch`, the change-log epoch: a random v4 UUID, the expression migration 0001 used. */
export const NEW_EPOCH_SQL = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;

/** `meta.rooms_epoch` (Plan 8 Task 5): 16 hex characters, within the room route's `^[0-9A-Za-z]{1,20}$`; '0' stays the never-bumped sentinel. */
export const NEW_ROOMS_EPOCH_SQL = 'lower(hex(randomblob(8)))';

/** The one statement the rewind runbook runs after a Time Travel restore (`ernation-backup rewind-sql`, docs/YEDEK.md §1). */
export function rewindEpochSql(): string {
  return `UPDATE meta SET value = CASE key WHEN 'epoch' THEN ${NEW_EPOCH_SQL} ELSE ${NEW_ROOMS_EPOCH_SQL} END WHERE key IN ('epoch', 'rooms_epoch')`;
}
