import { ERRORS, errorMessage, type ErrorCode, type ErrorParams } from '@ernation/shared';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';

// Notion's error object for every /v1 answer (Plan 7 Task 1, P7-R36/F29):
// {object: 'error', status, code, message, request_id, ernation_code}. `code` is Notion's
// (by status), `ernation_code` always the ErNation code (shared/src/errors.ts), so a client that
// knows ErNation can tell `page_locked` from `page_conflict` while a Notion client reads `code`.

export const NOTION_VERSION = '2025-09-03';

export type NotionErrorCode =
  | 'invalid_json'
  | 'invalid_request_url'
  | 'missing_version'
  | 'validation_error'
  | 'unauthorized'
  | 'restricted_resource'
  | 'object_not_found'
  | 'conflict_error'
  | 'rate_limited'
  | 'internal_server_error'
  | 'service_unavailable';

export type NotionError = { object: 'error'; status: number; code: NotionErrorCode; message: string; request_id: string; ernation_code: string };

/** ErNation codes that are Notion's own codes too and keep their name. */
const OWN_CODES = new Set<string>(['invalid_json', 'missing_version', 'invalid_request_url']);

const BY_STATUS: Record<number, NotionErrorCode> = {
  400: 'validation_error',
  401: 'unauthorized',
  403: 'restricted_resource',
  404: 'object_not_found',
  409: 'conflict_error', // page_locked, page_conflict
  413: 'validation_error',
  423: 'restricted_resource', // Plan 8's import_locked (P7-R45/F38)
  429: 'rate_limited',
  500: 'internal_server_error',
  503: 'service_unavailable',
};

/**
 * ErNation codes whose Notion answer does not follow their HTTP status (P7-R45): the import lock
 * (Plan 8 F36) is 409 on ErNation's own API, which would read as Notion's `conflict_error`; to a
 * Notion client it is a resource it may not change now, `restricted_resource` with HTTP 403.
 */
const BY_CODE: Record<string, { status: number; code: NotionErrorCode }> = {
  import_locked: { status: 403, code: 'restricted_resource' },
};

/** The Turkish text of `code` with its params filled; a code this build does not know reads as unexpected. */
const messageOf = (code: string, params?: ErrorParams) => (Object.hasOwn(ERRORS, code) ? errorMessage(code as ErrorCode, params) : errorMessage('unexpected'));

/** Notion's error object for an ErNation error (`status` and code `code`, its text filled from `params`). */
export function toNotionError(status: number, code: string, params?: ErrorParams): NotionError {
  const override = Object.hasOwn(BY_CODE, code) ? BY_CODE[code]! : null;
  const notion = override?.code ?? (OWN_CODES.has(code) ? (code as NotionErrorCode) : (BY_STATUS[status] ?? 'internal_server_error'));
  return { object: 'error', status: override?.status ?? status, code: notion, message: messageOf(code, params), request_id: crypto.randomUUID(), ernation_code: code };
}

/** The headers every /v1 answer carries. */
export const V1_HEADERS = { 'notion-version': NOTION_VERSION, 'cache-control': 'no-store' } as const;

/** A /v1 error response: Notion's error object with the /v1 headers (and `headers`, such as Retry-After). */
export function notionErrorResponse(status: number, code: string, params?: ErrorParams, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}): Response {
  const error = toNotionError(status, code, params);
  return new Response(JSON.stringify({ ...error, ...extra }), {
    status: error.status,
    headers: { 'content-type': 'application/json; charset=UTF-8', ...V1_HEADERS, ...headers },
  });
}

/**
 * `v1.onError`: an ErNation error (`fail`, a JSON {error, code, params} body) becomes Notion's
 * error object with the same status and Retry-After; anything else is a 500 whose cause goes to
 * the Worker log only.
 */
export async function v1OnError(err: Error, _c: Context): Promise<Response> {
  if (!(err instanceof HTTPException)) {
    console.error(err);
    return notionErrorResponse(500, 'unexpected');
  }
  const res = err.getResponse();
  let body: { code?: unknown; params?: unknown; edited_at?: unknown; current_markdown?: unknown } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // not one of ours
  }
  const code = typeof body.code === 'string' ? body.code : 'unexpected';
  const params = body.params && typeof body.params === 'object' ? (body.params as ErrorParams) : undefined;
  const retry = res.headers.get('retry-after');
  // A body conflict carries what to merge into (ErNation extensions, as `ernation_code`): the body's
  // time `if_unchanged_since` takes and its markdown as the caller may see it (P7-R67).
  const extra: Record<string, unknown> = {};
  if (typeof body.edited_at === 'string') extra.edited_at = body.edited_at;
  if (typeof body.current_markdown === 'string') extra.current_markdown = body.current_markdown;
  return notionErrorResponse(res.status, code, params, retry ? { 'retry-after': retry } : {}, extra);
}

/** `v1.notFound` (and the app's 404 under /v1): an address the API does not have. */
export const v1NotFound = () => notionErrorResponse(404, 'invalid_request_url');
