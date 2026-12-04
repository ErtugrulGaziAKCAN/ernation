// The epoch guard of a room's D1 writes (Plan 9 Task 2, P9-R11 as restated by P9-R58, P9-R64).
//
// A room records the `meta.rooms_epoch` its stored state belongs to (RoomClock.roomsEpoch). Every D1
// batch it sends starts with this statement: while the epoch in D1 is still the room's, it inserts
// nothing; once D1 was rewound and the epoch moved to a fresh value (bumpRoomsEpoch), it inserts a
// row that `epoch_guard`'s CHECK refuses, and D1 rolls the whole batch back (a batch is one
// transaction). The room then resets itself (PageRoom.purge `reset`) and its sockets close with 4410.

/** The guard statement: fails the batch when `meta.rooms_epoch` is not `roomsEpoch`. First in the batch, 1 row read, no row written. */
export function epochGuard(db: D1Database, roomsEpoch: string): D1PreparedStatement {
  return db.prepare(`INSERT INTO epoch_guard (ok) SELECT 0 WHERE (SELECT value FROM meta WHERE key = 'rooms_epoch') IS NOT ?1`).bind(roomsEpoch);
}

/** The name of `epoch_guard.ok`'s CHECK constraint (migration 0039): SQLite puts a named constraint's name in its error text, whatever else D1 wraps around it. */
export const EPOCH_GUARD_TOKEN = 'rooms_epoch_stale_guard';

/** Whether `e` is the guard's refusal: its text carries the constraint's name (EPOCH_GUARD_TOKEN), which this code owns. */
export function isEpochGuardFailure(e: unknown): boolean {
  const text = e instanceof Error ? `${e.message} ${String((e as { cause?: unknown }).cause ?? '')}` : '';
  return text.includes(EPOCH_GUARD_TOKEN);
}

/** Thrown by a room's guarded batch when the guard failed: the room is already ending itself (callers answer as for any failed D1 write). */
export class EpochStale extends Error {
  constructor() {
    super('rooms_epoch_stale');
    this.name = 'EpochStale';
  }
}
