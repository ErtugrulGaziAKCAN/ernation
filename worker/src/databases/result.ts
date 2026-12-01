import type { ErrorCode, ErrorParams } from '@ernation/shared';
import { HTTPException } from 'hono/http-exception';
import { errorBody, fail } from '../auth/http';
import { PropertiesConflict } from '../content/content';

// What a Workspace DO method answers: a value, or a refusal the Worker turns into its HTTP error.
// A refusal is a value, not a throw: an RPC error would lose its status and code.

export type DbResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; code: ErrorCode; params?: ErrorParams; extra?: Record<string, unknown>; headers?: Record<string, string> };

export const ok = <T>(value: T): DbResult<T> => ({ ok: true, value });

/** A refusal with its HTTP status (`code` is in shared/src/errors.ts). */
export function refuse(status: number, code: ErrorCode, params?: ErrorParams): { ok: false; status: number; code: ErrorCode; params?: ErrorParams } {
  return params ? { ok: false, status, code, params } : { ok: false, status, code };
}

/**
 * The value, or the refusal thrown as the Worker's JSON error (`fail`); a properties conflict
 * (`page_conflict` with `extra.current_properties`) is thrown as PropertiesConflict, a schema
 * conflict with its `extra` (`current_schema`, `version`) in the body.
 */
export function unwrap<T>(r: DbResult<T>): T {
  if (r.ok) return r.value;
  if (r.code === 'page_conflict' && r.extra && 'current_properties' in r.extra && typeof r.params?.edited_at === 'number') {
    throw new PropertiesConflict(r.params.edited_at, r.extra.current_properties as Record<string, unknown>);
  }
  // A schema conflict carries the current schema and version to rebuild on (P4-R81).
  if (r.code === 'schema_conflict' && r.extra) {
    throw new HTTPException(409, {
      res: new Response(JSON.stringify({ ...errorBody(r.code, r.params), ...r.extra }), { status: 409, headers: { 'content-type': 'application/json; charset=UTF-8' } }),
    });
  }
  return fail(r.status, r.code, { ...(r.params ? { params: r.params } : {}), ...(r.headers ? { headers: r.headers } : {}) });
}
