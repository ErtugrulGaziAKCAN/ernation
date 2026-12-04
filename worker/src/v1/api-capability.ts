import type { Capability } from '@ernation/shared';

// The capabilities an access token needs on ErNation's own REST API (`/api/*`; P7-R18/F11, P7-R51,
// spec §7). requireUser refuses a token that lacks one with 403 `capability_missing {capability}`.
// Web sessions and OAuth connections hold every capability (OAuth is refused on /api anyway:
// `connector_only`). The routes' own rules still apply on top: templates' content, export, import
// and the Inbox need the web session (F26, P6-R68), so a capability never opens what the session
// rule closes. Thread writes are open to tokens holding `insert_comments` (Plan 7 Task 6, P7-R19).
//
// The /v1 routes have their rows here too (Plan 7 Task 6 onward): a /v1 route reads its caller
// through `v1Caller` (door.ts), which asks for exactly its row's capabilities.
//
// Every mounted /api route has its own row below (worker/test/api-capability.test.ts reads the
// app's route list and fails on a route without one), so a new route never falls silently to a
// default. Only an unknown path does: a read needs `read_content`, anything else both content
// writes (it answers 404 anyway).

const NONE: readonly Capability[] = [];
const READ: readonly Capability[] = ['read_content'];
const READ_USERS: readonly Capability[] = ['read_content', 'read_user_info'];
const READ_COMMENTS: readonly Capability[] = ['read_content', 'read_comments'];
const WRITE_COMMENTS: readonly Capability[] = ['insert_comments'];
/** A write on /api may create and change in one call, so it needs both (insert- or update-only tokens write through /v1 and MCP). */
const WRITE: readonly Capability[] = ['update_content', 'insert_content'];

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
/** A route as Hono writes it: `:name` is one path segment, a trailing `/*` the route and everything under it. */
type Row = readonly [methods: readonly Method[] | Method, route: string, caps: readonly Capability[]];
const WRITES: readonly Method[] = ['POST', 'PUT', 'PATCH', 'DELETE'];

/** First match wins. */
const ROWS: readonly Row[] = [
  ['GET', '/api/health', NONE],
  // Access tokens and connections (minting, connections and the people screens need the web session).
  ['GET', '/api/tokens', READ],
  ['POST', '/api/tokens', WRITE],
  ['DELETE', '/api/tokens/:id', NONE], // the route lets a token revoke only itself (`token_self_only`)
  ['GET', '/api/connections', READ],
  ['DELETE', '/api/connections/:id', WRITE],
  // People: user info; emails only with read_user_email (the routes leave them out).
  ['GET', '/api/users/*', READ_USERS],
  ['PATCH', '/api/users/:id', WRITE],
  ['GET', '/api/invites', READ_USERS],
  ['DELETE', '/api/invites/:id', WRITE],
  ['GET', '/api/signups', READ_USERS],
  ['POST', '/api/signups/:id/approve', WRITE],
  ['POST', '/api/signups/:id/reject', WRITE],
  // Workspace and teamspaces (a teamspace's members carry emails only with read_user_email).
  ['GET', '/api/workspace/usage', READ],
  ['PATCH', '/api/workspace', WRITE],
  // Plan 8 Task 12: the room reset after a D1 restore (the owner's web session only; a token then gets 403).
  ['POST', '/api/workspace/rooms/reset', WRITE],
  ['GET', '/api/workspace/maintenance', READ],
  ['POST', '/api/workspace/maintenance', WRITE],
  ['POST', '/api/workspace/files/reconcile', WRITE],
  ['GET', '/api/teamspaces', READ],
  ['GET', '/api/teamspaces/:id', READ],
  ['POST', '/api/teamspaces', WRITE],
  ['PATCH', '/api/teamspaces/:id', WRITE],
  ['POST', '/api/teamspaces/:id/archive', WRITE],
  ['POST', '/api/teamspaces/:id/restore', WRITE],
  ['POST', '/api/teamspaces/:id/join', WRITE],
  ['POST', '/api/teamspaces/:id/members', WRITE],
  ['DELETE', '/api/teamspaces/:id/members/:userId', WRITE],
  // Comment threads (token writes need insert_comments, P7-R19).
  ['GET', '/api/pages/:id/threads/*', READ_COMMENTS],
  [WRITES, '/api/pages/:id/threads/*', WRITE_COMMENTS],
  // Pages: reads.
  ['POST', '/api/pages/previews', READ], // a read sent as POST (ruling on review m6)
  ['POST', '/api/pages/titles', READ], // a read sent as POST; the route itself is session-only (P5b-R46)
  ['GET', '/api/pages/:id', READ],
  ['GET', '/api/pages/:id/content', READ],
  ['GET', '/api/pages/:id/properties', READ],
  ['GET', '/api/pages/:id/history', READ],
  ['GET', '/api/pages/:id/history/:vid', READ],
  ['GET', '/api/pages/:id/share', READ], // pending invites' emails only with read_user_email
  ['GET', '/api/pages/:id/backlinks', READ], // Plan 6 Task 6
  ['GET', '/api/tree', READ],
  ['GET', '/api/trash', READ],
  ['GET', '/api/changes', READ],
  ['GET', '/api/resolve/:ref', READ],
  ['GET', '/api/link-preview', READ],
  ['GET', '/api/files/:pageId/:fileId', READ],
  // The live editor's socket: the web session only; the route refuses every token (P7-R113).
  ['GET', '/api/rooms/:id', READ],
  // Pages: writes.
  ['POST', '/api/pages', WRITE],
  ['PATCH', '/api/pages/:id', WRITE],
  ['DELETE', '/api/pages/:id', WRITE],
  ['PUT', '/api/pages/:id/content', WRITE],
  ['PATCH', '/api/pages/:id/properties', WRITE],
  ['POST', '/api/pages/:id/move', WRITE],
  ['POST', '/api/pages/:id/restore', WRITE],
  ['POST', '/api/pages/:id/duplicate', WRITE],
  ['POST', '/api/pages/:id/apply-template', WRITE],
  ['POST', '/api/pages/:id/history/:vid/restore', WRITE],
  ['PUT', '/api/pages/:id/share', WRITE],
  ['DELETE', '/api/pages/:id/share/:principal', WRITE],
  ['POST', '/api/pages/:id/share/reset', WRITE],
  ['DELETE', '/api/trash/:id', WRITE],
  ['PUT', '/api/favorites/:pageId', WRITE],
  ['DELETE', '/api/favorites/:pageId', WRITE],
  ['POST', '/api/files', WRITE],
  ['POST', '/api/files/copy', WRITE],
  // Search and databases.
  ['POST', '/api/search', READ],
  ['GET', '/api/databases/:id', READ],
  ['GET', '/api/databases/:id/templates', READ],
  ['GET', '/api/databases/:id/live', READ],
  ['POST', '/api/databases/:id/query', READ],
  ['POST', '/api/databases/:id/rows/read', READ], // a read sent as POST (ruling on review m6)
  ['POST', '/api/databases', WRITE],
  ['POST', '/api/databases/:id/duplicate', WRITE],
  ['POST', '/api/databases/:id/export', WRITE],
  ['POST', '/api/databases/:id/forms/:viewId/responses', WRITE],
  ['PATCH', '/api/databases/:id/layout', WRITE],
  ['PATCH', '/api/databases/:id/description', WRITE],
  ['POST', '/api/databases/:id/placement', WRITE],
  ['POST', '/api/databases/:id/rows', WRITE],
  ['POST', '/api/databases/:id/rows/:rowId/duplicate', WRITE],
  ['POST', '/api/databases/:id/rows/from-template', WRITE],
  ['POST', '/api/databases/:id/rows/import', WRITE],
  ['POST', '/api/databases/:id/rows/move', WRITE],
  ['PATCH', '/api/databases/:id/schema', WRITE],
  ['POST', '/api/databases/:id/templates', WRITE],
  ['PUT', '/api/databases/:id/default-template', WRITE],
  ['PATCH', '/api/databases/:id/views', WRITE],
  ['GET', '/api/linked-views/:id', READ],
  ['POST', '/api/linked-views', WRITE],
  ['PATCH', '/api/linked-views/:id', WRITE],
  ['DELETE', '/api/linked-views/:id', WRITE],
  // Export (the web session, F26).
  ['POST', '/api/export/pages', WRITE],
  ['POST', '/api/export/plan', WRITE],
  ['POST', '/api/export/visible', WRITE],
  // The whole-workspace export's plan (Plan 9 Task 7): the owner's web session only.
  ['POST', '/api/export/workspace/plan', READ],
  // The Inbox (Plan 6 Task 7; the web session, F26). Its items include comments: reading it needs
  // read_comments too, so it never opens comment text to a token without it.
  ['GET', '/api/inbox', READ_COMMENTS],
  ['GET', '/api/inbox/count', READ],
  ['POST', '/api/inbox/read', WRITE],
  ['POST', '/api/inbox/archive', WRITE],
  // The Notion-shaped API (/v1, Plan 7). Task 6: search, comments.
  ['POST', '/v1/search', READ],
  // A POST that reads (P8-R105): it stays open during the owner's maintenance, as every read does.
  ['POST', '/v1/data_sources/:id/query', READ],
  ['GET', '/v1/comments', ['read_comments']],
  ['POST', '/v1/comments', WRITE_COMMENTS],
  ['PATCH', '/v1/comments/:id', WRITE_COMMENTS],
  ['DELETE', '/v1/comments/:id', WRITE_COMMENTS],
  // The Notion import (Plan 8 Task 1): runs and keys need the owner's web session (an access token
  // gets 403 import_session_required after these rows); the data routes take only an import key,
  // never a token (401 import_key_invalid), so their rows never open them to one.
  ['POST', '/api/import/runs', WRITE],
  ['POST', '/api/import/runs/:id/keys', WRITE],
  ['POST', '/api/import/runs/:id/close', WRITE],
  ['POST', '/api/import/runs/:id/discard', WRITE],
  ['GET', '/api/import/status', READ],
  ['GET', '/api/import/manifest', READ],
  ['GET', '/api/import/values/:dbId', READ],
  ['POST', '/api/import/notion', READ], // P8-R103: the import key's read-back in Notion's shape
  ['POST', '/api/import/settle/:dbId', WRITE],
  ['POST', '/api/import/users', NONE],
  ['POST', '/api/import/batch', NONE],
  ['POST', '/api/import/file', NONE], // Task 4: the import key's file upload
  // The backup door (Plan 9, P9-R69/F14): backup key only, never requireUser; a token or a session is
  // 401 backup_key_invalid at the door, so these rows never open a route to one. A route of the door
  // that needs the owner's session (GET /api/backup/status, Plan 9 Task 3) gets its own row above this one.
  // Settings › Yedekler (Plan 9 Task 3): the owner's web session (an access token gets 403
  // workspace_session_required after this row).
  ['GET', '/api/backup/status', READ],
  [['GET', ...WRITES], '/api/backup/*', NONE],
];

/** A route as an anchored pattern over the decoded path. */
function compile(route: string): RegExp {
  const all = route.endsWith('/*');
  const base = (all ? route.slice(0, -2) : route)
    .split('/')
    .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${base}${all ? '(?:/.*)?' : ''}$`);
}

const TABLE = ROWS.map(([methods, route, caps]) => ({ methods: typeof methods === 'string' ? [methods] : methods, route, pattern: compile(route), caps }));

/** The row for `method` on `path` (HEAD reads as GET; a trailing slash is ignored), or null for a route the table does not name. */
export function apiCapabilityRow(method: string, path: string): { route: string; caps: readonly Capability[] } | null {
  const m = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  const p = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  const row = TABLE.find((r) => (r.methods as readonly string[]).includes(m) && r.pattern.test(p));
  return row ? { route: row.route, caps: row.caps } : null;
}

/**
 * The capabilities a token caller must all hold for `method` on `path` (a decoded `/api/...`
 * path); an empty list means none. The route's row; for an unknown path a read needs
 * `read_content` and anything else `update_content` and `insert_content`.
 */
export function apiCapability(method: string, path: string): readonly Capability[] {
  const row = apiCapabilityRow(method, path);
  if (row) return row.caps;
  const m = method.toUpperCase();
  return m === 'GET' || m === 'HEAD' ? READ : WRITE;
}
