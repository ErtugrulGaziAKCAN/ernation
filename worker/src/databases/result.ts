import type { ErrorCode, ErrorParams } from '@ernation/shared';
import { fail } from '../auth/http';

// What a Workspace DO method answers: a value, or a refusal the Worker turns into its HTTP error.
// A refusal is a value, not a throw: an RPC error would lose its status and code.

export type DbResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; code: ErrorCode; params?: ErrorParams; extra?: Record<string, unknown> };

export const ok = <T>(value: T): DbResult<T> => ({ ok: true, value });

/** A refusal with its HTTP status (`code` is in shared/src/errors.ts). */
export function refuse(status: number, code: ErrorCode, params?: ErrorParams): { ok: false; status: number; code: ErrorCode; params?: ErrorParams } {
  return params ? { ok: false, status, code, params } : { ok: false, status, code };
}

/** The value, or the refusal thrown as the Worker's JSON error (`fail`). */
export function unwrap<T>(r: DbResult<T>): T {
  if (r.ok) return r.value;
  return fail(r.status, r.code, r.params ? { params: r.params } : {});
}
