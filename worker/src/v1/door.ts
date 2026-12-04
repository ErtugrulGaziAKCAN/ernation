import type { Capability } from '@ernation/shared';
import type { Context, MiddlewareHandler } from 'hono';
import { sha256Hex } from '../auth/crypto';
import { fail } from '../auth/http';
import { bearerToken, OAUTH_BEARER, requireCapability, tokenLookup, type AuthUser } from '../auth/session';
import { maintenanceApplies, restoreModeOn } from '../maintenance';
import type { AppEnv } from '../env';
import { apiCapabilityRow } from './api-capability';
import { NOTION_VERSION, V1_HEADERS } from './errors';

// The /v1 door (Plan 7 Task 1, spec §7): the Notion-shaped REST API takes only an integration
// token (`Authorization: Bearer ern_…`), never the web session's cookie and never the MCP
// connector's OAuth token (P7-R36/F29). The rate limit ran before (index.ts serve()); each route
// checks its own capability (`requireCapability`). Errors become Notion's error object in
// `v1.onError` (errors.ts).

const VERSION = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A `YYYY-MM-DD` that names a real day (2025-13-45 does not). */
function realDate(v: string): boolean {
  const m = VERSION.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/**
 * Checks `Notion-Version` (present, `YYYY-MM-DD`, not older than 2025-09-03; no D1 read is spent on
 * a request that fails it), then the token: none, a cookie only, an unknown or revoked token → 401
 * `session_required`; an OAuth-shaped bearer → 401 `connector_only`; a pending account → 403
 * `account_pending`. Sets `user` and `lang` (`en` when Accept-Language starts with `en`, else `tr`),
 * and every answer carries `Notion-Version: 2025-09-03` and `Cache-Control: no-store`.
 */
export const v1Door: MiddlewareHandler<AppEnv> = async (c, next) => {
  const version = c.req.header('notion-version');
  if (version === undefined) fail(400, 'missing_version');
  if (!realDate(version.trim()) || version.trim() < NOTION_VERSION) fail(400, 'unsupported_version');
  const header = c.req.header('authorization');
  const token = bearerToken(header);
  if (token === null) fail(401, header !== undefined && OAUTH_BEARER.test(header) ? 'connector_only' : 'session_required');
  const write = maintenanceApplies(c.req.method, c.req.path);
  const { user, maintenance } = await tokenLookup(c.env.DB, await sha256Hex(token), write);
  // A token row without a public id (none exist: 0003 came before any token) cannot be named as Notion's bot user.
  if (!user || !user.connection) fail(401, 'session_required');
  if (user.status === 'pending') fail(403, 'account_pending');
  // The owner's maintenance (P8-R101): /v1 writes wait, reads go on.
  if (write && (maintenance || restoreModeOn(c.env))) fail(503, 'maintenance');
  if (c.env.AUTH_PROOF) c.env.AUTH_PROOF.proven = true; // the rate limit may trust this token now
  c.set('user', user);
  c.set('lang', (c.req.header('accept-language') ?? '').trim().toLowerCase().startsWith('en') ? 'en' : 'tr');
  await next();
  for (const [name, value] of Object.entries(V1_HEADERS)) c.header(name, value);
};

/**
 * The caller the door let in, once it holds `capability` (null: none needed, as `users/me`).
 * Every /v1 route reads its caller only through this, so none can be written without naming
 * the capability it needs (default-deny, review m2).
 */
export function v1User(c: Context<AppEnv>, capability: Capability | null): AuthUser {
  const me = c.get('user');
  if (!me) fail(401, 'session_required');
  if (capability !== null) requireCapability(me, capability);
  return me;
}

/** A JSON answer whose text D1 or a Durable Object built: passed through without a parse. */
export function v1Json(c: Context<AppEnv>, text: string, status: 200 | 201 = 200): Response {
  return c.body(text, status, { 'content-type': 'application/json; charset=UTF-8' });
}

/**
 * The caller the door let in, holding every capability its route's row in the capability table
 * names (api-capability.ts; Plan 7 Task 6 onward). A /v1 route without a row is a 500: a route
 * never runs on a default.
 */
export function v1Caller(c: Context<AppEnv>): AuthUser {
  const me = v1User(c, null);
  const row = apiCapabilityRow(c.req.method, c.req.path);
  if (!row) throw new Error(`no capability row for ${c.req.method} ${c.req.routePath}`);
  for (const cap of row.caps) requireCapability(me, cap);
  return me;
}
