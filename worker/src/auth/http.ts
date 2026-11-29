import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { errorMessage, type ErrorCode, type ErrorParams } from '@ernation/shared';

/** The JSON body of an error: the Turkish text, its code and the params the text was filled from. */
export function errorBody(code: ErrorCode, params?: ErrorParams): { error: string; code: ErrorCode; params?: ErrorParams } {
  return params ? { error: errorMessage(code, params), code, params } : { error: errorMessage(code), code };
}

/** Throw a JSON error response `{"error": <Turkish>, "code": code}` (src/errors.ts has every code). */
export function fail(status: number, code: ErrorCode, opts: { params?: ErrorParams; headers?: Record<string, string> } = {}): never {
  throw new HTTPException(status as 400, {
    res: new Response(JSON.stringify(errorBody(code, opts.params)), {
      status,
      headers: { 'content-type': 'application/json; charset=UTF-8', ...opts.headers },
    }),
  });
}

/** A lowercase, dashed UUID: the shape of every public id (pages, users, teamspaces, tokens, invites). */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const ROLES = ['owner', 'membership_admin', 'member', 'guest'] as const;
export type Role = (typeof ROLES)[number];

/** Trimmed, lower-cased email, or null when it does not look like one. */
export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const e = v.trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

/** Drops control (Cc) and format (Cf, e.g. bidi overrides) characters, keeping U+200D so ZWJ emoji stay whole. */
function stripInvisible(v: string): string {
  return v.replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === '\u200D' ? ch : ''));
}

/** A display name without control characters, at most 100 code points (emoji stay whole); null if empty. */
export function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const n = Array.from(stripInvisible(v).trim()).slice(0, 100).join('').trim();
  return n || null;
}

/** Text without control characters, trimmed; null when empty or longer than `max` code points. */
export function cleanLabel(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const n = stripInvisible(v).trim();
  return n && Array.from(n).length <= max ? n : null;
}

/** Multi-line text: control characters other than line breaks and tabs dropped, trimmed; null when empty or longer than `max` code points. */
export function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const n = v.replace(/\r\n?/g, '\n').replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === '\u200D' || ch === '\n' || ch === '\t' ? ch : '')).trim();
  return n && Array.from(n).length <= max ? n : null;
}

/** A small JSON object body: refused by declared size, then by real byte size. */
export async function jsonBody(c: Context, maxBytes: number): Promise<Record<string, unknown>> {
  if (Number(c.req.header('content-length') ?? 0) > maxBytes) fail(413, 'request_too_large');
  const text = await c.req.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) fail(413, 'request_too_large');
  let v: unknown;
  try {
    v = text ? JSON.parse(text) : {};
  } catch {
    fail(400, 'invalid_request');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(400, 'invalid_request');
  return v as Record<string, unknown>;
}

/** Requires an application/json content type, so a cross-site form cannot post without a CORS preflight. */
export function requireJson(c: Context) {
  if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) fail(415, 'json_required');
}
