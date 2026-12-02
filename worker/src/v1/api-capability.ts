import type { Capability } from '@ernation/shared';

// The capabilities an access token needs on ErNation's own REST API (`/api/*`; P7-R18/F11, spec §7).
// requireUser refuses a token that lacks one with 403 `capability_missing {capability}`. Web sessions
// and OAuth connections hold every capability (OAuth is refused on /api anyway: `connector_only`).
// The routes' own rules still apply on top: thread writes, templates' content, export and import need
// the web session (F26, P6-R68), so a capability never opens what the session rule closes.

const NONE: readonly Capability[] = [];
const READ: readonly Capability[] = ['read_content'];
const READ_USERS: readonly Capability[] = ['read_content', 'read_user_info'];
const READ_COMMENTS: readonly Capability[] = ['read_content', 'read_comments'];
const WRITE_COMMENTS: readonly Capability[] = ['insert_comments'];
/** A write on /api may create and change in one call, so it needs both (insert- or update-only tokens write through /v1 and MCP). */
const WRITE: readonly Capability[] = ['update_content', 'insert_content'];

const TOKEN = /^\/api\/tokens\/[^/]+$/;
const QUERY = /^\/api\/databases\/[^/]+\/query$/;
const USERS = /^\/api\/users(?:\/|$)/;
const THREADS = /^\/api\/pages\/[^/]+\/threads(?:\/|$)/;

/**
 * The capabilities a token caller must all hold for `method` on `path` (a `/api/...` pathname);
 * an empty list means none. First match wins:
 * - `DELETE /api/tokens/:id`: none (the route itself lets a token revoke only itself, `token_self_only`);
 * - `POST /api/search`, `POST /api/databases/:id/query`: `read_content` (reads sent as POST);
 * - `GET`/`HEAD /api/users*`: `read_content`, `read_user_info`;
 * - `GET`/`HEAD /api/pages/:id/threads*`: `read_content`, `read_comments`;
 * - `POST`/`PATCH`/`PUT`/`DELETE /api/pages/:id/threads*`: `insert_comments`;
 * - any other `GET`/`HEAD`: `read_content`;
 * - any other method: `update_content`, `insert_content`.
 */
export function apiCapability(method: string, path: string): readonly Capability[] {
  const m = method.toUpperCase();
  const p = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  const read = m === 'GET' || m === 'HEAD';
  if (m === 'DELETE' && TOKEN.test(p)) return NONE;
  if (m === 'POST' && (p === '/api/search' || QUERY.test(p))) return READ;
  if (read && USERS.test(p)) return READ_USERS;
  if (read && THREADS.test(p)) return READ_COMMENTS;
  if ((m === 'POST' || m === 'PATCH' || m === 'PUT' || m === 'DELETE') && THREADS.test(p)) return WRITE_COMMENTS;
  if (read) return READ;
  return WRITE;
}
