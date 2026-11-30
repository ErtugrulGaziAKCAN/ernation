import type { Env } from '../env';

/** Production timing of a page room (spec §4, §9). Only e2e (`e2e/serve.mjs`) shortens it, through `.dev.vars`. */
export const ROOM_FLUSH_MS = 30_000;
export const ROOM_SNAPSHOT_IDLE_MS = 120_000;
export const ROOM_SNAPSHOT_MAX_MS = 600_000;
export const ROOM_RECHECK_MS = 60_000;

export type RoomTiming = { flushMs: number; snapshotIdleMs: number; snapshotMaxMs: number; recheckMs: number };

type TimingVars = Pick<Env, 'ROOM_FLUSH_MS' | 'ROOM_SNAPSHOT_IDLE_MS' | 'ROOM_SNAPSHOT_MAX_MS' | 'ROOM_RECHECK_MS'>;

/** A var that is a whole number ≥ 0 overrides its default; anything else is ignored. */
function ms(value: string | undefined, fallback: number): number {
  if (value === undefined || !/^\d+$/.test(value.trim())) return fallback;
  return Number(value);
}

export function roomTiming(env: TimingVars): RoomTiming {
  return {
    flushMs: ms(env.ROOM_FLUSH_MS, ROOM_FLUSH_MS),
    snapshotIdleMs: ms(env.ROOM_SNAPSHOT_IDLE_MS, ROOM_SNAPSHOT_IDLE_MS),
    snapshotMaxMs: ms(env.ROOM_SNAPSHOT_MAX_MS, ROOM_SNAPSHOT_MAX_MS),
    recheckMs: ms(env.ROOM_RECHECK_MS, ROOM_RECHECK_MS),
  };
}
